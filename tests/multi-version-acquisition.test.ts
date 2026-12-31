import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DownloadJobStore, LibraryRepository, MediaCatalogRepository, PluginDocumentStore, ReleaseDecisionStore } from "@tantalar/db";
import { EventTypes, type DownloadStatus, type IndexedRelease } from "@tantalar/contracts";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { buildServer } from "../apps/server/src/http.js";
import { defaultQualityConfiguration, QualitySettings } from "../apps/server/src/quality-settings.js";
import { VersionProfiles } from "../apps/server/src/version-profiles.js";
import { GrabPipeline, toCandidate } from "../apps/server/src/acquisition/pipeline.js";
import { runAutomaticAcquisition } from "../apps/server/src/acquisition/managed-search.js";
import { runUpgradeSearch } from "../apps/server/src/acquisition/upgrade-search.js";

const movieCap = "dev.tantalar.capability.automation.movies";
const importerCap = "dev.tantalar.capability.importer";
const moviePlugin = "dev.tantalar.plugin.movies";
const libraryPlugin = "dev.tantalar.plugin.library";
let kernel: Kernel, app: Awaited<ReturnType<typeof buildServer>>, root: string;
let headers: Record<string, string>, libraryId: string, overrideId: string, versionId: string, movieId: string;
let releases: IndexedRelease[], jobs: DownloadJobStore, decisions: ReleaseDecisionStore, quality: QualitySettings;
let status: Map<string, DownloadStatus>, files: Map<string, string>, sequence: number;
const movies = () => kernel.container.resolve(movieCap);
const importer = () => kernel.container.resolve(importerCap);
const path = () => `/api/v1/acquisition/managed/movie/${movieId}`;
const request = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
const manifest = (id: string, capability: string, entry: string) => ({ id, version: "0.1.0", protocolVersion: 1,
  provides: [capability], requires: [], subscriptions: [], entry: { command: `node ${resolve(entry)}` } });

function release(quality: string, guid = quality): IndexedRelease {
  return { guid, title: `Fixture Movie 2024 ${quality}`, kind: "torrent", downloadUrl: `https://fixture.invalid/${guid}`,
    sizeBytes: 1024, seeders: 20, publishedAt: "2026-10-27T00:00:00Z", categories: [1000], indexerId: "fixture-indexer" };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-version-acquisition-"));
  kernel = await boot({ env: {}, skipConfigPlugins: true,
    cliOverrides: { database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  kernel.scheduler.stop();
  await kernel.scheduler.drain();
  const documents = new PluginDocumentStore(kernel.db);
  await documents.put(moviePlugin, "state", { movies: [{ id: "legacy", title: "Legacy Movie", year: 2024,
    monitored: true, minimumAvailability: "announced", profile: { name: "hd", preferredQualities: ["1080p"] }, acquiredGuid: null }] });
  await kernel.supervisor.mount(manifest(moviePlugin, movieCap, "plugins/movies/dist/plugin.js"), {});
  await kernel.supervisor.mount(manifest(libraryPlugin, importerCap, "plugins/library/dist/plugin.js"), {});
  for (const folder of ["movies", "override"]) await mkdir(join(root, folder));
  const libraries = new LibraryRepository(kernel.db);
  libraryId = (await libraries.create({ name: "Movies", kind: "movie", rootPath: join(root, "movies") })).id;
  overrideId = (await libraries.create({ name: "4K", kind: "movie", rootPath: join(root, "override") })).id;
  quality = new QualitySettings(kernel.db);
  versionId = (await new VersionProfiles(kernel.db).save({ name: "4K HDR", qualityProfile: defaultQualityConfiguration().profiles[2]! })).id;
  movieId = (await movies().invoke("add-movie", { title: "Fixture Movie", year: 2024, monitored: true,
    minimumAvailability: "announced", destinationLibraryId: libraryId, profile: { name: "hd", preferredQualities: ["1080p"] },
    wantedVersionProfileIds: ["default", versionId] }) as { movieId: string }).movieId;
  await movies().invoke("set-monitoring", { movieId: "legacy", monitored: false });
  jobs = new DownloadJobStore(kernel.db);
  decisions = new ReleaseDecisionStore(kernel.db);
  releases = [release("1080p"), release("2160p")];
  status = new Map(); files = new Map(); sequence = 0;
  kernel.container.register({ pluginId: "fixture-indexer", capability: "dev.tantalar.capability.indexer", invoke: async () => ({ releases }) });
  kernel.container.register({ pluginId: "fixture-client", capability: "dev.tantalar.capability.download-client", invoke: async (operation, payload) => {
    if (operation === "add") {
      const downloadId = `download-${++sequence}`;
      const value: DownloadStatus = { downloadId, itemKey: String(payload.itemKey), state: "queued", progressPercent: 0, sizeBytes: 1024 };
      status.set(downloadId, value);
      const source = join(root, "movies", `${downloadId}.mkv`);
      await writeFile(source, `${payload.title}:${payload.versionId}:${downloadId}`);
      files.set(downloadId, source);
      return value;
    }
    const id = String(payload.downloadId);
    if (operation === "status") return status.get(id);
    if (operation === "completed-files") return { files: [{ path: files.get(id), sizeBytes: 1024 }] };
    if (operation === "remove") return { removed: true };
    throw new Error(`Unexpected client operation ${operation}`);
  } });
  const user = await kernel.auth.createUser("admin", "fixture-password", "admin");
  const session = await kernel.auth.createSession(user);
  headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
  app = await buildServer({ auth: kernel.auth, db: kernel.db, bus: kernel.bus, supervisor: kernel.supervisor, container: kernel.container, ready: () => true,
    ops: { auth: kernel.auth, db: kernel.db, bus: kernel.bus, supervisor: kernel.supervisor, container: kernel.container, ready: () => true, dataDir: root } });
});
afterEach(async () => {
  await app?.close();
  await kernel?.shutdown();
  if (root) await rm(root, { recursive: true, force: true });
});

async function grab(version = "default") {
  const search = await request("GET", `${path()}/releases?versionId=${version}`);
  expect(search.statusCode, search.body).toBe(200);
  const candidate = search.json().releases.find((row: { accepted: boolean }) => row.accepted);
  expect(candidate, search.body).toBeTruthy();
  const result = await request("POST", `${path()}/grab`, { versionId: version, releaseId: candidate.releaseId });
  expect(result.statusCode, result.body).toBe(202);
  return result.json().download.downloadId as string;
}
async function complete(...ids: string[]) {
  for (const id of ids) status.set(id, { ...status.get(id)!, state: "completed", progressPercent: 100 });
  await syncQueue();
  for (const id of ids) expect((await jobs.list({ includeHistory: true })).find(row => row.providerJobId === id), JSON.stringify(await jobs.list()))
    .toMatchObject({ importHandoffPath: expect.any(String), removed: true });
}
const catalog = () => new MediaCatalogRepository(kernel.db).findByItemKey(movieId);

describe("movie version acquisition", () => {
  it("applies the saved codec to interactive and automatic searches and supports clearing it", async () => {
    await movies().invoke("update-movie", { movieId, wantedVersionProfileIds: ["default"] });
    releases = [release("1080p x265", "first"), release("1080p AVC", "second")];
    const url = "/api/v1/quality";
    const original = (await request("GET", url)).json();
    const first = async () => (await request("GET", `${path()}/releases`)).json().releases[0].title;
    expect(await first()).toBe(releases[0]!.title);
    expect((await request("PUT", url, { ...original, preferredVideoCodec: "invalid" })).statusCode).toBe(400);
    expect((await request("PUT", url, { ...original, preferredVideoCodec: "h264" })).statusCode).toBe(200);
    expect((await request("GET", url)).json().preferredVideoCodec).toBe("h264");
    expect(await first()).toBe(releases[1]!.title);
    expect(await runAutomaticAcquisition(kernel.container, decisions, jobs, kernel.bus, 20, undefined, quality)).toMatchObject({ grabbed: 1 });
    expect(await jobs.list()).toMatchObject([{ title: releases[1]!.title }]);
    expect((await request("PUT", url, original)).statusCode).toBe(200);
    expect(await quality.read()).toEqual(original);
  });

  it("keeps an old preference in profiles and lets the title override or clear it", async () => {
    const store = new PluginDocumentStore(kernel.db);
    const original = defaultQualityConfiguration();
    await store.put("dev.tantalar.core.quality", "settings", { ...original, preferredVideoCodec: "h264" });
    const versions = new VersionProfiles(kernel.db);
    const old = await versions.get(versionId);
    await store.put("dev.tantalar.core.version-profiles", versionId, old);
    expect((await quality.read()).profiles.map(profile => profile.preferredVideoCodec)).toEqual(["h264", "h264", "h264"]);
    const settings = { ...original, profiles: original.profiles.map(profile => profile.name === "hd"
      ? { ...profile, preferredVideoCodec: "hevc" } : profile) };
    expect((await request("PUT", "/api/v1/quality", settings)).statusCode).toBe(200);
    expect(await quality.read()).toEqual(settings);
    expect((await versions.get(versionId)).qualityProfile?.preferredVideoCodec).toBe("h264");
    await versions.save({ name: old.name, qualityProfile: original.profiles[2]! }, versionId);
    expect((await versions.get(versionId)).qualityProfile?.preferredVideoCodec).toBeUndefined();
    releases = [release("1080p AVC", "one"), release("1080p x265", "two")];
    const first = async () => (await request("GET", `${path()}/releases`)).json().releases[0].title;
    expect(await first()).toBe(releases[1]!.title);
    expect((await request("PATCH", path(), { videoCodecOverride: "bad" })).statusCode).toBe(400);
    for (const [videoCodecOverride, index] of [["none", 0], ["h264", 0], [null, 1]] as const) {
      expect((await request("PATCH", path(), { videoCodecOverride })).statusCode).toBe(200);
      expect((await request("PATCH", path(), { languages: [] })).statusCode).toBe(200);
      expect((await request("GET", path())).json().item.videoCodecOverride).toBe(videoCodecOverride ?? undefined);
      expect(await first()).toBe(releases[index]!.title);
    }
    releases.reverse();
    await versions.save({ name: old.name, qualityProfile: { ...original.profiles[2]!, preferredVideoCodec: "hevc" } }, versionId);
    const namedFirst = async () => (await request("GET", `${path()}/releases?versionId=${versionId}`)).json().releases[0].title;
    expect(await namedFirst()).toBe(releases[0]!.title);
    expect((await request("PATCH", path(), { videoCodecOverride: "h264" })).statusCode).toBe(200);
    expect(await namedFirst()).toBe(releases[1]!.title);
    await request("PATCH", path(), { wantedVersionProfileIds: ["default"] });
    await runAutomaticAcquisition(kernel.container, decisions, jobs, kernel.bus, 20, undefined, quality);
    expect(await jobs.list()).toMatchObject([{ title: releases[1]!.title }]);
  });

  it("never swaps a named version for the preferred codec at the same resolution below cutoff", async () => {
    releases = [release("1080p x264", "original")];
    await complete(await grab(versionId));
    const before = await catalog();
    const versions = new VersionProfiles(kernel.db);
    const version = await versions.get(versionId);
    await versions.save({ name: version.name, qualityProfile: { ...defaultQualityConfiguration().profiles[2]!, preferredVideoCodec: "hevc" } }, versionId);
    expect((await versions.get(versionId)).qualityProfile?.preferredVideoCodec).toBe("hevc");
    releases = [release("1080p HEVC", "same")];
    const result = await runUpgradeSearch(kernel.db, kernel.container, jobs, decisions, kernel.bus, quality, "codec-check");
    expect(result.counts).toMatchObject({ searched: 1, grabbed: 0, failed: 0 });
    expect(sequence).toBe(1);
    expect(await catalog()).toEqual(before);
  });

  it("saves remux rules separately and applies the same source restriction on manual and automatic searches", async () => {
    await movies().invoke("update-movie", { movieId, wantedVersionProfileIds: ["default"] });
    const url = "/api/v1/quality";
    const original = defaultQualityConfiguration();
    const settings = { ...original, profiles: original.profiles.map(profile => ({ ...profile, remuxOnly: profile.name === "hd" })) };
    releases = [release("1080p BluRay x264", "encode"), { ...release("1080p BluRay REMUX AVC", "disc"), sizeBytes: 32_000_000_000 }];
    const search = async () => (await request("GET", `${path()}/releases`)).json().releases;
    expect((await request("PUT", url, settings)).statusCode).toBe(200);
    expect(await search()).toMatchObject([
      { title: releases[1]!.title, accepted: true },
      { title: releases[0]!.title, accepted: false, overridable: false, reasons: [{ code: "bluray_remux_required" }] },
    ]);
    const rules = { min: 0, preferred: 200, max: 250 };
    const movie = { "1080p": rules, "2160p": rules };
    const series = { ...movie, "1080p": { ...rules, max: 500 } };
    const save = (max: number) => request("PUT", url, { ...settings, remuxSizes: { movie: { ...movie, "1080p": { ...rules, max } }, series } });
    expect((await save(10)).statusCode).toBe(400);
    expect((await save(250)).statusCode).toBe(200);
    expect(await search()).toEqual(expect.arrayContaining([expect.objectContaining({ title: releases[1]!.title, accepted: false })]));
    expect((await quality.effective(original.profiles[1]!, "series", 45)).remuxSizeDefinitions).toEqual(series);
    expect((await save(400)).statusCode).toBe(200);
    expect(await runAutomaticAcquisition(kernel.container, decisions, jobs, kernel.bus, 20, undefined, quality)).toMatchObject({ grabbed: 1 });
    expect(await jobs.list()).toMatchObject([{ title: releases[1]!.title }]);
    expect((await quality.read()).sizes).toEqual(original.sizes);
  });

  it("includes the codec and disc source in an automatic search result", async () => {
    await movies().invoke("update-movie", { movieId, wantedVersionProfileIds: ["default"] });
    releases = [release("1080p BluRay REMUX AVC", "disc")];
    const response = await request("POST", `${path()}/auto-search`, { versionId: "default" });
    expect(response.json().attempts).toMatchObject([{
      outcome: "grabbed", release: { quality: "1080p", videoCodec: "h264", bluRayRemux: true },
    }]);
  });

  it("does not import a job removed while waiting for the library", async () => {
    const id = await grab();
    const [job] = await jobs.list();
    const library = importer();
    const invoke = library.invoke.bind(library);
    const calls = vi.spyOn(library, "invoke").mockImplementation(async (operation, payload) => {
      if (operation === "configure-roots") await jobs.remove(job!.jobId);
      return invoke(operation, payload);
    });
    status.set(id, { ...status.get(id)!, state: "completed", progressPercent: 100 });
    await syncQueue();
    expect(calls).toHaveBeenCalledWith("configure-roots", expect.anything());
    expect(calls).not.toHaveBeenCalledWith("import", expect.anything());
    expect(await catalog()).toEqual([]);
  });

  it("shows real library plugin progress in the queue until the import returns", async () => {
    // Without strict verification, a hardlink import reads nothing and has no progress.
    const saved = await app.inject({ method: "PUT", url: "/api/v1/settings/import-verification", headers, payload: { strict: true } });
    expect(saved.statusCode, saved.body).toBe(200);
    const id = await grab();
    const [job] = await jobs.list();
    const bytes = (await readFile(files.get(id)!)).length;
    const publish = kernel.bus.publish.bind(kernel.bus);
    let active: unknown;
    // Sample before the server acknowledges the plugin event. Even a tiny
    // fixture still has an active RPC here, without waiting on a timer.
    const observer = vi.spyOn(kernel.bus, "publish").mockImplementation(async event => {
      if (event.producer === libraryPlugin && event.type === EventTypes.ImportCompleted) {
        active = (await request("GET", "/api/v1/queue")).json().jobs[0];
      }
      return publish(event);
    });
    try { await complete(id); } finally { observer.mockRestore(); }
    expect(active).toMatchObject({
      jobId: job!.jobId, status: "importing",
      importProgress: { phase: "hashing", bytes, totalBytes: bytes, bytesPerSecond: expect.any(Number) },
    });
    expect(kernel.supervisor.getImportProgress(job!.jobId)).toBeUndefined();
  });

  it("refuses a second import or source removal while the importer still owns the job", async () => {
    await grab();
    const [job] = await jobs.list();
    await jobs.updateProgress(job!.jobId, { state: "completed", warning: "Import failed: timed out" });
    const busy = vi.spyOn(kernel.supervisor, "isImportRunning").mockReturnValue(true);
    for (const action of ["retry", "remove"]) {
      const response = await request("POST", `/api/v1/queue/${job!.jobId}/actions`, { action, deleteDataFiles: true });
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toMatch(/import.*running/i);
    }
    expect(await jobs.get(job!.jobId)).toMatchObject({ removed: false, warnings: ["Import failed: timed out"] });
    busy.mockRestore();
    expect((await request("POST", `/api/v1/queue/${job!.jobId}/actions`, { action: "retry" })).statusCode).toBe(200);
  });

  it.each([false, true])("binds the import to the queue job and preserves seeding with strict verification %s", async strict => {
    const invoke = vi.spyOn(importer(), "invoke");
    const downloadId = await grab();
    const job = (await jobs.list()).find(row => row.providerJobId === downloadId)!;
    const source = files.get(downloadId)!;
    const original = await readFile(source);
    if (strict) {
      const saved = await app.inject({ method: "PUT", url: "/api/v1/settings/import-verification", headers, payload: { strict } });
      expect(saved.statusCode, saved.body).toBe(200);
    }
    await complete(downloadId);
    expect(invoke).toHaveBeenCalledWith("import", expect.objectContaining({
      jobId: job.jobId, strictVerification: strict,
    }));
    expect(await readFile(source)).toEqual(original);
    expect(await readFile((await catalog())[0]!.path)).toEqual(original);
  });

  it("rejects a read-only destination before download and accepts a writable replacement", async () => {
    const search = await request("GET", path() + "/releases");
    const releaseId = search.json().releases.find((row: { accepted: boolean }) => row.accepted).releaseId;
    await chmod(join(root, "override"), 0o555);
    await movies().invoke("update-movie", { movieId, destinationLibraryId: overrideId });
    try {
      const edit = await request("PATCH", path(), { destinationLibraryId: overrideId, overview: "Revised" });
      expect(edit.statusCode).toBe(200);
      const blocked = await request("POST", path() + "/grab", { releaseId });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().error).toMatch(/writable library/i);
      expect(sequence).toBe(0);
      expect(await jobs.list()).toEqual([]);
      const options = await request("GET", "/api/v1/acquisition/destinations?kind=movie");
      expect(options.json().libraries).toEqual([{ id: libraryId, name: "Movies" }]);
      await movies().invoke("update-movie", { movieId, destinationLibraryId: libraryId });
      const download = await grab();
      await complete(download);
      expect((await catalog())[0]?.libraryId).toBe(libraryId);
    } finally { await chmod(join(root, "override"), 0o755); }
  });

  // The library root is writable, but an existing title folder inside it belongs to another user.
  it.skipIf(process.getuid?.() === 0)("names a nested title folder that blocks an import", async () => {
    const titleFolder = join(root, "movies", "Fixture Movie (2024)");
    await mkdir(titleFolder);
    await chmod(titleFolder, 0o555);
    try {
      const options = await request("GET", "/api/v1/acquisition/destinations?kind=movie");
      // Two writable movie libraries, in the existing name order: the first is the default.
      expect(options.json().libraries).toEqual([{ id: overrideId, name: "4K" }, { id: libraryId, name: "Movies" }]);
      const id = await grab();
      status.set(id, { ...status.get(id)!, state: "completed", progressPercent: 100 });
      await expect(syncQueue()).rejects.toThrow(/Import failed/);
      const [job] = await jobs.list();
      expect(job).toMatchObject({ removed: false, importHandoffPath: null });
      expect(job!.warnings).toEqual([`Import failed: Tantalar cannot write to ${titleFolder}. Give Tantalar write access to this folder or choose a writable library, then retry.`]);
      expect(await catalog()).toEqual([]);
    } finally { await chmod(titleFolder, 0o755); }
  });

  it("names the path from a permission error raised during the copy", async () => {
    const id = await grab();
    const library = importer();
    const invoke = library.invoke.bind(library);
    const staged = join(root, "movies", "Fixture Movie (2024)", ".tantalar-import-fixture.partial");
    vi.spyOn(library, "invoke").mockImplementation(async (operation, payload) => {
      if (operation === "import") throw new Error(`io_error: EACCES: permission denied, open '${staged}'`);
      return invoke(operation, payload);
    });
    status.set(id, { ...status.get(id)!, state: "completed", progressPercent: 100 });
    await expect(syncQueue()).rejects.toThrow(/Import failed/);
    const [job] = await jobs.list();
    expect(job!.warnings).toEqual([`Import failed: The importer cannot access ${staged}. Give Tantalar access to this path, then retry.`]);
  });

  it("grabs in parallel, imports both files, and keeps version decisions and acquisition state", async () => {
    const ids = await Promise.all([grab(), grab(versionId)]);
    expect(new Set(ids).size).toBe(2);
    expect((await jobs.list()).map(row => row.versionId).sort()).toEqual(["default", versionId].sort());
    await complete(...ids);
    const rows = await catalog();
    expect(rows).toHaveLength(2);
    const standard = rows.find(row => row.versionId === "default")!;
    const uhd = rows.find(row => row.versionId === versionId)!;
    expect(standard.path).toBe(join(root, "movies", "Fixture Movie (2024)", "Fixture Movie (2024) 1080p.mkv"));
    expect(uhd.path).toBe(join(root, "movies", "Fixture Movie (2024)", "Fixture Movie (2024) 2160p - 4K HDR.mkv"));
    expect(await readFile(standard.path, "utf8")).toContain("1080p:default");
    expect(await readFile(uhd.path, "utf8")).toContain(`2160p:${versionId}`);
    expect((await decisions.listForItem(movieId)).map(row => row.versionId).sort()).toEqual(["default", versionId].sort());
    const movie = await movies().invoke("get-movie", { movieId }) as any;
    expect(movie.acquiredGuid).toBe(`file:${standard.fileId}`);
    expect(movie.versionAcquisitions[versionId].acquiredGuid).toBe(`file:${uhd.fileId}`);
    expect((await request("GET", "/api/v1/acquisition/wanted")).json().items).toEqual([]);
    await kernel.supervisor.unmount(moviePlugin);
    await kernel.supervisor.mount(manifest(moviePlugin, movieCap, "plugins/movies/dist/plugin.js"), {});
    expect((await movies().invoke("scan", {}) as any).wanted).toEqual([]);
  });

  it("excludes active and installed sibling releases in search and every grab path", async () => {
    releases = [release("1080p")];
    const stale = (await request("GET", `${path()}/releases?versionId=${versionId}`)).json().releases[0];
    const first = await grab();
    const assertExcluded = async () => {
      const search = await request("GET", `${path()}/releases?versionId=${versionId}`);
      expect(search.statusCode).toBe(200);
      expect(search.json().releases[0]).toMatchObject({ accepted: false,
        reasons: expect.arrayContaining([expect.objectContaining({ code: "release_held_by_sibling_version" })]) });
      const second = await request("POST", `${path()}/grab`, { versionId, releaseId: stale.releaseId });
      expect(second.statusCode).toBe(409);
      const pipeline = new GrabPipeline({ bus: kernel.bus, container: kernel.container, jobs });
      const input = { itemKey: movieId, versionId, candidates: releases.map(toCandidate), profile: { name: "hd", preferredQualities: ["1080p"] } };
      expect(await pipeline.decide({ ...input, mode: "automatic" })).toMatchObject({ grabbed: false });
      expect(await pipeline.decide({ ...input, mode: "interactive", chosenGuid: releases[0]!.guid })).toMatchObject({ grabbed: false, blockedReason: "duplicate_release" });
      expect(sequence).toBe(1);
    };
    await assertExcluded();
    await complete(first);
    await assertExcluded();
    expect((await catalog())).toHaveLength(1);
    // A removed import no longer reserves its release.
    await kernel.db.deleteFrom("media_catalog").where("itemKey", "=", movieId).execute();
    expect((await request("GET", `${path()}/releases?versionId=${versionId}`)).json().releases[0].accepted).toBe(true);
  });

  it("serializes sibling dispatch across automatic and interactive pipeline instances", async () => {
    const input = { itemKey: movieId, candidates: [toCandidate(release("1080p"))], profile: { name: "hd", preferredQualities: ["1080p"] } };
    const pipeline = () => new GrabPipeline({ bus: kernel.bus, container: kernel.container, jobs: new DownloadJobStore(kernel.db) });
    const results = await Promise.all([
      pipeline().decide({ ...input, mode: "automatic" }),
      pipeline().decide({ ...input, mode: "interactive", versionId, chosenGuid: "1080p" }),
    ]);
    expect(results.filter(result => result.grabbed)).toHaveLength(1);
    expect(results.find(result => !result.grabbed)?.blockedReason).toBe("duplicate_release");
    expect(sequence).toBe(1);
    expect(await jobs.list()).toHaveLength(1);
  });

  describe("manual override of a rejected release", () => {
    const cam = (qualityLabel: string, guid = `cam-${qualityLabel}`) => ({ ...release(qualityLabel, guid), title: `Fixture Movie 2024 ${qualityLabel} HDTS x264` });
    const search = async () => (await request("GET", `${path()}/releases`)).json().releases as
      Array<{ releaseId: string; title: string; accepted: boolean; overridable: boolean; reasons: Array<{ code: string }> }>;
    const override = (row: { releaseId: string; reasons: Array<{ code: string }> }, overrideReasons = row.reasons.map(reason => reason.code)) =>
      request("POST", `${path()}/grab`, { releaseId: row.releaseId, overrideReasons });

    it("downloads, records and imports only the confirmed release", async () => {
      await movies().invoke("update-movie", { movieId, wantedVersionProfileIds: ["default"] });
      releases = [cam("480p"), cam("480p", "other-cam")];
      const rows = await search();
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ accepted: false, overridable: true, reasons: expect.arrayContaining([expect.objectContaining({ code: "quality_below_profile" })]) });

      // Automatic search and an unconfirmed grab keep the rules.
      expect(await runAutomaticAcquisition(kernel.container, decisions, jobs, kernel.bus, 20, undefined, quality)).toMatchObject({ searched: 1, grabbed: 0 });
      expect((await request("POST", `${path()}/grab`, { releaseId: rows[0]!.releaseId })).statusCode).toBe(409);
      const incomplete = await override(rows[0]!, ["size_exceeds_limit"]);
      expect(incomplete.statusCode).toBe(409);
      expect(incomplete.json().error).toMatch(/reasons changed/);
      expect((await override(rows[0]!, [])).statusCode).toBe(400);
      expect(sequence).toBe(0);

      const accepted = await override(rows[0]!);
      expect(accepted.statusCode, accepted.body).toBe(202);
      expect(sequence).toBe(1);
      expect((await decisions.listForItem(movieId))[0]).toMatchObject({ mode: "interactive", outcome: "accepted", overridden: true, guid: "cam-480p",
        reasons: expect.arrayContaining(["Manual override: quality below the profile minimum"]) });
      const audits = await kernel.db.selectFrom("audit_log").selectAll().where("action", "=", "release.grabbed").execute();
      expect(JSON.stringify(audits)).toContain("quality_below_profile");
      await complete(accepted.json().download.downloadId);
      expect(await catalog()).toMatchObject([{ quality: "480p" }]);

      // The override is spent: the other release stays rejected, and a better file still upgrades this one.
      expect((await search()).every(row => !row.accepted)).toBe(true);
      releases = [release("1080p", "proper-copy")];
      expect((await runUpgradeSearch(kernel.db, kernel.container, jobs, decisions, kernel.bus, quality, "after-override")).counts).toMatchObject({ grabbed: 1 });
    });

    it("keeps blocklist and other-version rejections final", async () => {
      releases = [cam("480p")];
      await decisions.block({ guid: "cam-480p", itemKey: movieId, reason: "fixture" });
      const [blocked] = await search();
      expect(blocked).toMatchObject({ accepted: false, overridable: false });
      const refused = await override(blocked!);
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toMatch(/cannot be overridden/);
      await decisions.unblock("cam-480p");

      releases = [release("1080p")];
      await grab(versionId);
      const [held] = await search();
      expect(held).toMatchObject({ accepted: false, overridable: false });
      expect((await override(held!)).statusCode).toBe(409);
      expect(sequence).toBe(1);
    });

    it("refuses a download that the importer could not place", async () => {
      releases = [release("1080p")];
      await complete(await grab());
      releases = [cam("720p"), cam("1080p"), cam("unknown"), cam("2160p")];
      const rows = await search();
      expect(rows.map(row => [row.title.split(" ")[3], row.accepted, row.overridable]).sort()).toEqual([
        ["1080p", false, false], ["2160p", false, true], ["720p", false, false], ["unknown", false, false]]);
      expect((await override(rows.find(row => row.title.includes("720p"))!)).statusCode).toBe(409);
      await kernel.db.updateTable("media_catalog").set({ quality: "unknown" }).where("itemKey", "=", movieId).execute();
      expect((await search()).every(row => !row.overridable)).toBe(true);
      expect(sequence).toBe(1);
    });

    it("checks the refreshed policy at dispatch and never applies to automatic mode", async () => {
      const pipeline = new GrabPipeline({ bus: kernel.bus, container: kernel.container, jobs });
      const candidate = toCandidate(cam("480p"));
      const profile = { name: "hd", preferredQualities: ["1080p"] };
      const input = { itemKey: movieId, candidates: [candidate], profile, overrideReasons: ["quality_below_profile", "cinema_recording_not_allowed"], chosenGuid: candidate.release.guid };
      expect(await pipeline.decide({ ...input, mode: "automatic" })).toMatchObject({ grabbed: false });
      expect(await pipeline.decide({ ...input, mode: "interactive",
        refreshContext: async () => ({ profile: { ...profile, minSeeders: 100 }, versionId: "default", itemKey: movieId }) }))
        .toMatchObject({ grabbed: false, blockedReason: "no_qualifying_release" });
      expect(sequence).toBe(0);
      expect(await pipeline.decide({ ...input, mode: "interactive" })).toMatchObject({ grabbed: true, overriddenReasons: expect.arrayContaining(["quality_below_profile"]) });
    });
  });

  it("releases the profile lock during search and rejects a deselected version before dispatch", async () => {
    const search = await request("GET", `${path()}/releases?versionId=${versionId}`);
    const releaseId = search.json().releases.find((row: any) => row.accepted).releaseId;
    let entered!: () => void, releaseSearch!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { releaseSearch = resolve; });
    kernel.container.resolve("dev.tantalar.capability.indexer").invoke = async () => { entered(); await held; return { releases }; };
    const grabRequest = request("POST", `${path()}/grab`, { versionId, releaseId }).then(response => response);
    await started;
    try {
      const update = await request("PATCH", path(), { wantedVersionProfileIds: ["default"] });
      expect(update.statusCode).toBe(200);
    } finally { releaseSearch(); }
    expect((await grabRequest).statusCode).toBe(400);
    expect(sequence).toBe(0);
  });

  it("flags an unavailable wanted profile and continues other automatic searches", async () => {
    await new PluginDocumentStore(kernel.db).delete("dev.tantalar.core.version-profiles", versionId);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const wanted = await request("GET", "/api/v1/acquisition/wanted");
      expect(wanted.statusCode).toBe(200);
      expect(wanted.json().items.find((row: any) => row.versionId === versionId)).toMatchObject({
        versionName: "Unavailable version", versionUnavailable: true, recovery: null,
      });
      expect(await runAutomaticAcquisition(kernel.container, decisions, jobs, kernel.bus, 20, undefined, quality))
        .toMatchObject({ eligible: 2, searched: 1, grabbed: 1, skipped: 1, failed: 0 });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("unavailable"), { itemKey: movieId, versionId });
    } finally { warn.mockRestore(); }
  });

  it("refuses dispatch when the refreshed context names another item", async () => {
    const pipeline = new GrabPipeline({ bus: kernel.bus, container: kernel.container, jobs });
    const profile = { name: "hd", preferredQualities: ["1080p"] };
    await expect(pipeline.decide({ itemKey: movieId, candidates: [toCandidate(release("1080p"))], profile, mode: "automatic",
      refreshContext: async () => ({ profile, versionId: "default", itemKey: `${movieId}-other` }) }))
      .rejects.toMatchObject({ statusCode: 409 });
    await expect(pipeline.decide({ itemKey: movieId, versionId, candidates: [toCandidate(release("1080p"))], profile, mode: "automatic",
      refreshContext: async () => ({ profile, versionId: "default", itemKey: movieId }) }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(sequence).toBe(0);
    expect(await jobs.list()).toHaveLength(0);
  });

  it("records the refused release when every automatic fallback is refused", async () => {
    await movies().invoke("update-movie", { movieId, wantedVersionProfileIds: ["default"] });
    releases = [release("480p", "policy-rejected"), release("1080p", "first-held"), release("1080p", "held")];
    const client = kernel.container.resolve("dev.tantalar.capability.download-client"), invoke = client.invoke;
    client.invoke = async (operation, payload) => {
      if (operation === "add" && /\/(first-)?held$/.test(String(payload.sourceUrl))) throw new Error("duplicate_release: This torrent already belongs to another download job.");
      return invoke(operation, payload);
    };
    expect(await runAutomaticAcquisition(kernel.container, decisions, jobs, kernel.bus, 20, undefined, quality))
      .toMatchObject({ searched: 1, grabbed: 0, failed: 0 });
    expect(await decisions.listForItem(movieId)).toMatchObject([{ outcome: "rejected", guid: "held",
      reasons: ["Another version of this title already uses this release."] }]);
  });

  it("searches a movie on its release date, not before", async () => {
    const availableAt = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
    const run = () => runAutomaticAcquisition(kernel.container, decisions, jobs, kernel.bus, 20, undefined, quality);
    releases = [];
    await movies().invoke("update-movie", { movieId, wantedVersionProfileIds: ["default"], minimumAvailability: "released", availableAt: availableAt(2) });
    expect((await movies().invoke("scan", {}) as { wanted: unknown[] }).wanted).toMatchObject([{ movieId, availableAt: availableAt(2), minimumAvailability: "released" }]);
    expect(await run()).toMatchObject({ eligible: 1, searched: 0, skipped: 1 });
    await movies().invoke("update-movie", { movieId, availableAt: availableAt(0) });
    expect(await run()).toMatchObject({ eligible: 1, searched: 1, skipped: 0 });
  });

  it.each([true, false])("continues automatic acquisition after RPC duplicate_release (alternative=%s)", async alternative => {
    await movies().invoke("update-movie", { movieId, wantedVersionProfileIds: ["default"] });
    releases = [release("1080p", "held"), ...(alternative ? [release("720p", "alternative")] : [])];
    const client = kernel.container.resolve("dev.tantalar.capability.download-client"), invoke = client.invoke;
    client.invoke = async (operation, payload) => {
      if (operation === "add" && String(payload.sourceUrl).endsWith("/held")) throw new Error("duplicate_release: This torrent already belongs to another download job.");
      return invoke(operation, payload);
    };
    const result = await runAutomaticAcquisition(kernel.container, decisions, jobs, kernel.bus, 20, undefined, quality);
    expect(result).toMatchObject({ searched: 1, grabbed: alternative ? 1 : 0, failed: 0 });
    expect(sequence).toBe(alternative ? 1 : 0);
    const records = await decisions.listForItem(movieId);
    expect(records).toMatchObject([{ outcome: alternative ? "accepted" : "rejected", guid: alternative ? "alternative" : "held" }]);
    if (!alternative) expect(records[0]!.reasons).toEqual(["Another version of this title already uses this release."]);
  });

  it("uses the current profile when policy changes during an interactive search", async () => {
    const search = await request("GET", `${path()}/releases?versionId=${versionId}`);
    const releaseId = search.json().releases.find((row: any) => row.accepted).releaseId;
    kernel.container.resolve("dev.tantalar.capability.indexer").invoke = async () => {
      await new VersionProfiles(kernel.db).save({ name: "4K HDR", qualityProfile: {
        ...defaultQualityConfiguration().profiles[1]!, preferredQualities: ["720p"], cutoff: "720p",
      } }, versionId);
      return { releases };
    };
    expect((await request("POST", `${path()}/grab`, { versionId, releaseId })).statusCode).toBe(409);
    expect(sequence).toBe(0);
  });

  it.each(["automatic", "upgrade"] as const)("rechecks the wanted assignment after %s search", async mode => {
    await movies().invoke("update-movie", { movieId, wantedVersionProfileIds: [versionId] });
    if (mode === "upgrade") {
      releases = [release("1080p")];
      await complete(await grab(versionId));
    }
    const before = sequence;
    releases = [release("2160p")];
    kernel.container.resolve("dev.tantalar.capability.indexer").invoke = async () => {
      await movies().invoke("update-movie", { movieId, wantedVersionProfileIds: ["default"] });
      return { releases };
    };
    const result = mode === "upgrade"
      ? (await runUpgradeSearch(kernel.db, kernel.container, jobs, decisions, kernel.bus, quality, "stale-upgrade")).counts
      : await runAutomaticAcquisition(kernel.container, decisions, jobs, kernel.bus, 20, undefined, quality);
    expect(result).toMatchObject({ searched: 1, grabbed: 0, skipped: 1, failed: 0 });
    expect(sequence).toBe(before);
  });

  it.each(["scheduled", "auto-search", "upgrade"] as const)("does not grab a cinema recording for a UHD target through %s", async mode => {
    await movies().invoke("update-movie", { movieId, wantedVersionProfileIds: [versionId] });
    if (mode === "upgrade") {
      releases = [release("1080p")];
      await complete(await grab(versionId));
    }
    const before = sequence;
    releases = [release("1080p HDTS x264-GRP", "hdts"), release("2160p CAM x265-GRP", "cam")];
    const run = async () => {
      if (mode === "upgrade") return (await runUpgradeSearch(kernel.db, kernel.container, jobs, decisions, kernel.bus, quality, "cinema")).counts;
      if (mode === "scheduled") return runAutomaticAcquisition(kernel.container, decisions, jobs, kernel.bus, 20, undefined, quality);
      const response = await request("POST", `${path()}/auto-search`, { versionId });
      expect(response.json().attempts).toMatchObject([{ searched: true }]);
      return { searched: 1, grabbed: response.json().attempts.filter((row: any) => row.outcome === "grabbed").length };
    };
    expect(await run()).toMatchObject({ searched: 1, grabbed: 0 });
    expect(sequence).toBe(before);
    const manual = await request("GET", `${path()}/releases?versionId=${versionId}`);
    for (const row of manual.json().releases) expect(row).toMatchObject({ accepted: false,
      reasons: expect.arrayContaining([{ code: "cinema_recording_not_allowed", message: "Rejected: recorded in a cinema (CAM or telesync)" }]) });
    // The same paths still take a real release.
    releases = [...releases, release("2160p WEB-DL", "retail")];
    expect(await run()).toMatchObject({ searched: 1, grabbed: 1 });
    expect((await jobs.list()).find(row => !row.removed)?.title).toBe("Fixture Movie 2024 2160p WEB-DL");
  });

  it("upgrades the custom version without changing the default file", async () => {
    releases = [release("1080p"), release("1080p", "custom-1080p")];
    const standardDownload = await grab();
    await complete(standardDownload, await grab(versionId));
    const before = await catalog();
    const standard = before.find(row => row.versionId === "default")!;
    const oldCustom = before.find(row => row.versionId === versionId)!;
    const standardBytes = await readFile(standard.path);
    releases = [release("2160p", "upgrade")];
    const result = await runUpgradeSearch(kernel.db, kernel.container, jobs, decisions, kernel.bus, quality, "upgrade-run");
    // The default file already has the best quality of its profile, so only the custom version is searched.
    expect(result.counts).toMatchObject({ searched: 1, grabbed: 1, skipped: 1, failed: 0 });
    const upgrade = (await jobs.list()).find(row => !row.removed)!;
    expect(upgrade.versionId).toBe(versionId);
    // An outage does not replace the download. It waits for Retry.
    await jobs.markFailed(upgrade.jobId, "The Usenet connection timed out or closed after retries. Retry to resume the saved download.");
    releases = [release("2160p", "another-upgrade")];
    expect(await runUpgradeSearch(kernel.db, kernel.container, jobs, decisions, kernel.bus, quality, "upgrade-outage"))
      .toMatchObject({ counts: { grabbed: 0 }, reasons: expect.arrayContaining([expect.stringContaining("Retry it in Downloads")]) });
    await jobs.retry(upgrade.jobId);
    await complete(upgrade.providerJobId!);
    const after = await catalog();
    expect(after).toHaveLength(2);
    expect(after.find(row => row.versionId === "default")).toEqual(standard);
    expect(await readFile(standard.path)).toEqual(standardBytes);
    expect(after.find(row => row.versionId === versionId)?.quality).toBe("2160p");
    await expect(readFile(oldCustom.path)).rejects.toThrow(/ENOENT/);
  });

  it("lists wanted rows and recovery jobs by version, then lists only missing 4K", async () => {
    const initial = (await request("GET", "/api/v1/acquisition/wanted")).json().items;
    expect(initial.map((row: any) => [row.versionId, row.versionName])).toEqual([["default", "Default"], [versionId, "4K HDR"]]);
    const ids = await Promise.all([grab(), grab(versionId)]);
    const custom = (await jobs.list()).find(row => row.versionId === versionId)!;
    await jobs.markFailed(custom.jobId, "fixture failure");
    const wanted = (await request("GET", "/api/v1/acquisition/wanted")).json().items;
    expect(wanted.find((row: any) => row.versionId === versionId).recovery).toEqual({ action: "retry", label: "Retry", jobId: custom.jobId });
    await jobs.remove(custom.jobId);
    await complete(ids[0]!);
    const missing = (await request("GET", "/api/v1/acquisition/wanted")).json().items;
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ versionId, versionName: "4K HDR", state: "missing", recovery: { action: "search" } });
  });

  it("shows failed imports in Wanted and does not grab the same version again", async () => {
    await grab();
    await grab(versionId);
    const custom = (await jobs.list()).find(row => row.versionId === versionId)!;
    const warning = "Import failed: The destination is read-only.";
    await jobs.updateProgress(custom.jobId, { state: "completed", progressPercent: 100, warning });
    const wanted = (await request("GET", "/api/v1/acquisition/wanted")).json().items;
    expect(wanted.find((row: any) => row.versionId === versionId)).toMatchObject({
      state: "failed", failureDetail: warning, recovery: { action: "retry", jobId: custom.jobId },
    });
    const before = sequence;
    expect(await runAutomaticAcquisition(kernel.container, decisions, jobs, kernel.bus, 20, undefined, quality))
      .toMatchObject({ searched: 0, skipped: 2 });
    expect(sequence).toBe(before);
  });

  it("searches missing versions independently and skips only the active version", async () => {
    await grab();
    const result = await runAutomaticAcquisition(kernel.container, decisions, jobs, kernel.bus, 20, undefined, quality);
    expect(result).toMatchObject({ eligible: 2, searched: 1, grabbed: 1, skipped: 1, failed: 0 });
    expect((await jobs.list()).filter(row => !row.removed).map(row => row.versionId).sort()).toEqual(["default", versionId].sort());
    expect(await runAutomaticAcquisition(kernel.container, decisions, jobs, kernel.bus, 20, undefined, quality))
      .toMatchObject({ searched: 0, skipped: 2 });
  });

  it("rejects unknown and unwanted versions before dispatch", async () => {
    const unwanted = await new VersionProfiles(kernel.db).save({ name: "Not selected", qualityProfile: defaultQualityConfiguration().profiles[2]! });
    for (const id of ["unknown", unwanted.id]) {
      expect((await request("GET", `${path()}/releases?versionId=${id}`)).statusCode).toBe(400);
      expect((await request("POST", `${path()}/grab`, { versionId: id, releaseId: "a".repeat(64) })).statusCode).toBe(400);
    }
    expect(await jobs.list()).toEqual([]);
  });

  it("uses the custom library override and its saved quality rules", async () => {
    // The name matches global HD settings. The saved version must still select 2160p.
    await new VersionProfiles(kernel.db).save({ name: "4K HDR", destinationLibraryId: overrideId,
      qualityProfile: { ...defaultQualityConfiguration().profiles[1]!, preferredQualities: ["2160p"], cutoff: "2160p" } }, versionId);
    await complete(await grab(versionId));
    expect((await catalog())[0]).toMatchObject({ versionId, libraryId: overrideId, quality: "2160p" });
    expect((await catalog())[0]!.path).toContain(join(root, "override"));
  });

  it("uses the only library when the library of the title was removed", async () => {
    await movies().invoke("update-movie", { movieId, destinationLibraryId: "removed-library" });
    const libraries = new LibraryRepository(kernel.db);
    const search = async () => {
      const candidate = (await request("GET", `${path()}/releases?versionId=default`)).json().releases.find((row: { accepted: boolean }) => row.accepted);
      return request("POST", `${path()}/grab`, { versionId: "default", releaseId: candidate.releaseId });
    };
    // Two libraries accept movies, so the person must choose.
    const refused = await search();
    expect(refused.statusCode).toBe(409);
    expect(refused.body).toMatch(/library of this title was removed/);
    await libraries.update(overrideId, { enabled: false });
    await complete(await grab());
    expect(await catalog()).toMatchObject([{ libraryId, versionId: "default" }]);
    expect(await movies().invoke("get-movie", { movieId })).toMatchObject({ destinationLibraryId: libraryId });
  });

  it.each([["removed", /library of this title was removed.*more than one/], ["disabled", /Select an enabled destination library/]] as const)(
    "explains a failed import when the library of the title is %s", async (state, message) => {
      const id = await grab();
      if (state === "removed") await movies().invoke("update-movie", { movieId, destinationLibraryId: "removed-library" });
      else await new LibraryRepository(kernel.db).update(libraryId, { enabled: false });
      status.set(id, { ...status.get(id)!, state: "completed", progressPercent: 100 });
      await expect(syncQueue()).rejects.toThrow(/Import failed/);
      expect((await jobs.list()).find(row => row.providerJobId === id)?.warnings.join(" ")).toMatch(message);
      expect(await catalog()).toEqual([]);
    });

  it("keeps legacy movie state and default catalog rows compatible", async () => {
    movieId = "legacy";
    releases = [{ ...release("1080p"), title: "Legacy Movie 2024 1080p" }];
    await movies().invoke("update-movie", { movieId, monitored: true, destinationLibraryId: libraryId });
    const old = await movies().invoke("get-movie", { movieId }) as any;
    expect(old.wantedVersionProfileIds).toEqual(["default"]);
    await complete(await grab());
    const rows = await catalog();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ versionId: "default" });
    expect(rows[0]!.path).toBe(join(root, "movies", "Legacy Movie (2024)", "Legacy Movie (2024) 1080p.mkv"));
    const acquired = await movies().invoke("get-movie", { movieId }) as any;
    expect(acquired.acquiredGuid).toBe(`file:${rows[0]!.fileId}`);
    expect(acquired.versionAcquisitions.default.acquiredGuid).toBe(acquired.acquiredGuid);
  });

  it("sanitizes version labels and rejects a path owned by another version, including identical bytes", async () => {
    const source = join(root, "movies", "source.mkv");
    await writeFile(source, "identical source bytes");
    await importer().invoke("configure-roots", { importRoots: [join(root, "movies")], sourceRoots: [] });
    const payload = { itemKey: movieId, sourcePath: source, destinationRoot: join(root, "movies"), kind: "movie", title: "Fixture Movie", year: 2024, quality: "2160p" };
    const first = await importer().invoke("import", { ...payload, versionId, versionName: "4K/HDR" }) as any;
    const standard = await importer().invoke("import", payload) as any;
    expect(first.destinationPath).toContain(" - 4K HDR.mkv");
    expect(first.destinationPath).not.toBe(standard.destinationPath);
    await expect(importer().invoke("import", { ...payload, versionId: "alias", versionName: "4K:HDR" })).rejects.toThrow(/collision/);
    expect(await readFile(first.destinationPath, "utf8")).toBe("identical source bytes");
    expect((await importer().invoke("library", {}) as any).items).toHaveLength(2);
    await kernel.supervisor.unmount(libraryPlugin);
    await kernel.supervisor.mount(manifest(libraryPlugin, importerCap, "plugins/library/dist/plugin.js"), {});
    await importer().invoke("configure-roots", { importRoots: [join(root, "movies")], sourceRoots: [] });
    await expect(importer().invoke("import", { ...payload, versionId, versionName: "4K/HDR" })).resolves.toMatchObject({ destinationPath: first.destinationPath, deduplicated: true });
    await expect(importer().invoke("import", payload)).resolves.toMatchObject({ destinationPath: standard.destinationPath, deduplicated: true });
  });

  it.each([true, false])("preserves a more recent extra copy on upgrade with known primary %s", async known => {
    releases = [release("720p")];
    await complete(await grab());
    const primary = (await catalog())[0]!;
    const extraPath = join(root, "movies", "Fixture Movie (2024) extra.mkv");
    await writeFile(extraPath, "extra bytes");
    const extra = (await new MediaCatalogRepository(kernel.db).put({
      libraryId, itemKey: movieId, path: extraPath, method: "existing", quality: "720p", sourceHash: "extra",
    })).record;
    await kernel.db.updateTable("media_catalog").set({ updatedAt: "2001-01-01T00:00:00Z" }).where("fileId", "=", primary.fileId).execute();
    releases = [release("1080p")];
    const replacement = await grab();
    if (!known) {
      await movies().invoke("mark-acquired", { movieId, guid: "file:missing" });
      status.set(replacement, { ...status.get(replacement)!, state: "completed", progressPercent: 100 });
      await expect(syncQueue()).rejects.toThrow(/Import failed/);
      expect((await jobs.list()).find(row => row.providerJobId === replacement)?.warnings.join(" ")).toContain("primary movie file");
      expect(await readFile(primary.path, "utf8")).toContain("720p:default");
    } else {
      await complete(replacement);
      const upgraded = (await catalog()).find(row => row.quality === "1080p")!;
      expect(await movies().invoke("get-movie", { movieId })).toMatchObject({ acquiredGuid: `file:${upgraded.fileId}` });
    }
    expect((await catalog()).map(row => row.fileId)).toContain(extra.fileId);
    expect(await readFile(extraPath, "utf8")).toBe("extra bytes");
  });

  it("defers replacement only when the same version is playing", async () => {
    releases = [release("720p")];
    await complete(await grab());
    const standard = (await catalog())[0]!;
    let playing = true;
    kernel.container.register({ pluginId: "fixture-serving", capability: "dev.tantalar.capability.serving", invoke: async operation =>
      operation === "playback-sessions" ? { sessions: playing ? [{ fileId: standard.fileId }] : [] } : {} });
    releases = [release("1080p")];
    const replacementId = await grab();
    status.set(replacementId, { ...status.get(replacementId)!, state: "completed", progressPercent: 100 });
    await syncQueue();
    expect((await jobs.list()).find(row => row.providerJobId === replacementId)?.importHandoffPath).toBeNull();
    expect(await readFile(standard.path, "utf8")).toContain("720p:default");
    releases = [release("2160p")];
    await complete(await grab(versionId));
    expect(await readFile(standard.path, "utf8")).toContain("720p:default");
    playing = false;
    await complete(replacementId);
  });
});

/** Imports run in the background, one at a time: sync, then let each completed job import. */
async function syncQueue() {
  for (let pass = 0; pass < 3; pass++) {
    await kernel.scheduler.runNow("core::download-sync");
    await kernel.queueOwners.drain();
  }
}
