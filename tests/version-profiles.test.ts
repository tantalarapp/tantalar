import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Kysely } from "kysely";
import { LibraryRepository, MediaCatalogRepository, DownloadJobStore, PluginDocumentStore, migrate, openDatabase, type Db } from "@tantalar/db";
import { AuthService } from "../apps/server/src/auth.js";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { buildServer } from "../apps/server/src/http.js";
import { defaultQualityConfiguration } from "../apps/server/src/quality-settings.js";
import { FileMaintenance } from "../apps/server/src/file-maintenance.js";
import { LibraryService } from "../apps/server/src/library.js";
import { identifyCatalogFile } from "../apps/server/src/catalog-identification.js";
import { VersionProfiles } from "../apps/server/src/version-profiles.js";
import { listManagedWanted } from "../apps/server/src/acquisition/managed-search.js";

let db: Kysely<Db>, app: Awaited<ReturnType<typeof buildServer>>, supervisor: Supervisor, scheduler: Scheduler, directory: string;
const container = new ServiceContainer();
const moviesId = "dev.tantalar.plugin.movies", moviesCap = "dev.tantalar.capability.automation.movies";
const seriesId = "dev.tantalar.plugin.series", seriesCap = "dev.tantalar.capability.automation.series";
let admin: Record<string, string>, viewer: Record<string, string>, movieId: string, seriesItemId: string, libraryId: string;
const profileBody = { name: "Standard 1080p", qualityProfile: defaultQualityConfiguration().profiles[1]! };
const movies = () => container.resolve(moviesCap);
const manifest = (id: string, capability: string, path: string) => ({
  id, version: "0.1.0", protocolVersion: 1, provides: [capability], requires: [], subscriptions: [],
  entry: { command: `node ${resolve(path)}` },
});
const movieManifest = manifest(moviesId, moviesCap, "plugins/movies/dist/plugin.js");

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "tantalar-profiles-api-"));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(directory, "test.db") });
  await migrate(db);
  const auth = new AuthService(db), bus = new EventBus(db);
  scheduler = new Scheduler(db);
  supervisor = new Supervisor({
    bus, container, scheduler, documents: new PluginDocumentStore(db),
    restartPolicy: { initialBackoffMs: 10, maxBackoffMs: 50, backoffMultiplier: 2, windowMs: 1000, maxRestartsInWindow: 5 },
    resolveEntry: value => { const [command, ...args] = value.entry.command.split(" "); return { command: command!, args, env: {} }; },
  });
  // An older movie document has no wanted version list.
  await new PluginDocumentStore(db).put(moviesId, "state", { movies: [{ id: "legacy", title: "Legacy", year: 2024,
    monitored: true, profile: { name: "hd", preferredQualities: ["1080p"] }, acquiredGuid: null }] });
  await supervisor.mount(movieManifest, {});
  await supervisor.mount(manifest(seriesId, seriesCap, "plugins/series/dist/plugin.js"), {});
  container.register({ pluginId: "metadata", capability: "dev.tantalar.capability.metadata-provider", invoke: async (_operation, payload) => ({
    found: true, metadata: { externalId: String(payload.externalId), kind: payload.kind, name: `API Movie ${payload.externalId}`, year: 2024,
      provider: "fixture", locale: "en-US", fetchedAt: "2026-10-27T10:00:00Z", source: "fixture" },
    episodes: [{ season: 1, episode: 1, title: "Pilot" }],
  }) });
  libraryId = (await new LibraryRepository(db).create({ name: "Movies", rootPath: directory, kind: "movie" })).id;
  movieId = String(((await movies().invoke("add-movie", { title: "Fixture Movie", year: 2024 })) as { movieId: string }).movieId);
  seriesItemId = String(((await container.resolve(seriesCap).invoke("add-series", { name: "Fixture Series", seasons: 1, episodesPerSeason: 1 })) as { seriesId: string }).seriesId);
  app = await buildServer({ auth, db, bus, supervisor, container, ready: () => true,
    ops: { auth, db, bus, supervisor, container,
      probeDetail: id => id === "measured" ? { streams: [
        { index: 0, type: "other", isDefault: true, isForced: false, height: 720 },
        { index: 1, type: "video", isDefault: false, isForced: false, width: 3840, height: 1600 },
      ] } : undefined,
      ready: () => true, dataDir: directory, sqlitePath: join(directory, "test.db") } });
  for (const role of ["admin", "viewer"] as const) {
    const user = await auth.createUser(role, `password-${role}-123`, role);
    const session = await auth.createSession(user);
    const headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
    if (role === "admin") admin = headers; else viewer = headers;
  }
});
afterAll(async () => {
  await app?.close();
  await supervisor?.stopAll();
  scheduler?.stop();
  await scheduler?.drain();
  await db?.destroy();
  if (directory) await rm(directory, { recursive: true, force: true });
});
const request = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: unknown, headers = admin) =>
  app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) });
let profileSequence = 0;
const createProfile = async () => {
  profileBody.name = `Standard 1080p ${++profileSequence}`;
  const result = await request("POST", "/api/v1/version-profiles", profileBody);
  expect(result.statusCode).toBe(201);
  return result.json().profile.id as string;
};

describe("version profiles API", () => {
  it("saves a series codec separately and restores inheritance on reset", async () => {
    const url = `/api/v1/acquisition/managed/series/${seriesItemId}`;
    for (const videoCodecOverride of ["h264", "hevc", "none", null]) {
      expect((await request("PATCH", url, { videoCodecOverride })).statusCode).toBe(200);
      expect((await request("GET", url)).json().item.videoCodecOverride).toBe(videoCodecOverride ?? undefined);
    }
  });

  it("offers Default and the 1080p and 4K presets on a new installation", async () => {
    const response = await request("GET", "/api/v1/version-profiles");
    expect(response.statusCode).toBe(200);
    expect(response.json().profiles).toEqual([
      { id: "default", name: "Default", qualityProfile: null },
      { id: "preset-1080p", name: "1080p", qualityProfile: { name: "hd", preferredQualities: ["1080p"], upgradeAllowed: true, cutoff: "1080p", preferProperRepack: true } },
      { id: "preset-4k", name: "4K", qualityProfile: { name: "uhd", preferredQualities: ["2160p"], upgradeAllowed: true, cutoff: "2160p", preferProperRepack: true } },
    ]);
    expect((await request("GET", "/api/v1/version-profiles/default")).json().profile.qualityProfile).toBeNull();
  });

  it("creates, reads, updates, persists and deletes a profile with audit rows", async () => {
    const id = await createProfile();
    expect((await request("GET", `/api/v1/version-profiles/${id}`)).json().profile).toMatchObject({ ...profileBody, id });
    const updated = await request("PUT", `/api/v1/version-profiles/${id}`, { ...profileBody, name: "4K HDR", destinationLibraryId: libraryId });
    expect(updated.statusCode).toBe(200);
    expect((await new VersionProfiles(db).get(id)).destinationLibraryId).toBe(libraryId);
    expect((await request("PUT", `/api/v1/version-profiles/${id}`, profileBody)).statusCode).toBe(200);
    expect((await new VersionProfiles(db).get(id)).destinationLibraryId).toBeUndefined();
    expect((await request("DELETE", `/api/v1/version-profiles/${id}`)).statusCode).toBe(200);
    expect((await request("GET", `/api/v1/version-profiles/${id}`)).statusCode).toBe(404);
    expect((await request("PUT", `/api/v1/version-profiles/${id}`, profileBody)).statusCode).toBe(404);
    expect((await request("DELETE", `/api/v1/version-profiles/${id}`)).statusCode).toBe(404);
    const audit = await db.selectFrom("audit_log").selectAll().where("targetId", "=", id).execute();
    expect(audit.map(row => row.action)).toEqual(["version-profile.created", "version-profile.updated", "version-profile.updated", "version-profile.deleted"]);
    expect(audit.every(row => row.actorUsername === "admin")).toBe(true);
  });

  it("protects default from deletion and update", async () => {
    expect((await request("DELETE", "/api/v1/version-profiles/default")).statusCode).toBe(409);
    expect((await request("PUT", "/api/v1/version-profiles/default", profileBody)).statusCode).toBe(409);
    expect((await new VersionProfiles(db).get("default")).qualityProfile).toBeNull();
  });

  it("rejects invalid names, quality values, cutoff and destination libraries", async () => {
    for (const body of [
      { ...profileBody, name: " " }, { ...profileBody, name: "" },
      { ...profileBody, qualityProfile: { ...profileBody.qualityProfile, preferredQualities: [] } },
      { ...profileBody, qualityProfile: { ...profileBody.qualityProfile, cutoff: "2160p" } },
      { ...profileBody, qualityProfile: { ...profileBody.qualityProfile, preferredQualities: ["invalid"] } },
      { ...profileBody, qualityProfile: { ...profileBody.qualityProfile, preferredQualities: ["1080p", "1080p"] } },
      { ...profileBody, qualityProfile: null }, { ...profileBody, destinationLibraryId: "missing" },
    ]) expect((await request("POST", "/api/v1/version-profiles", body)).statusCode, JSON.stringify(body)).toBe(400);
    expect((await db.selectFrom("audit_log").selectAll().where("targetType", "=", "version-profile").execute()).length).toBe(4);
  });

  for (const [method, path, body] of [
    ["GET", "/api/v1/version-profiles", undefined], ["GET", "/api/v1/version-profiles/default", undefined],
    ["POST", "/api/v1/version-profiles", profileBody], ["PUT", "/api/v1/version-profiles/default", profileBody],
    ["DELETE", "/api/v1/version-profiles/default", undefined],
  ] as const) it(`requires admin for ${method} ${path}`, async () => {
    expect((await request(method, path, body, {})).statusCode).toBe(401);
    expect((await request(method, path, body, viewer)).statusCode).toBe(403);
    if (method !== "GET") {
      expect((await request(method, path, body, { cookie: admin.cookie! })).statusCode).toBe(403);
      expect((await request(method, path, body, { ...admin, "x-csrf-token": "wrong" })).statusCode).toBe(403);
    }
  });
});

describe("managed movie version assignments", () => {
  it("shows measured resolution in the grid and editor without enabling replacements", async () => {
    const catalog = new MediaCatalogRepository(db);
    await catalog.put({ fileId: "measured", libraryId, itemKey: movieId, path: join(directory, "film.mkv"),
      quality: "unknown", method: "existing", sourceHash: "measured" });
    try {
      const list = (await request("GET", "/api/v1/acquisition/managed")).json();
      expect(list.items.find((item: any) => item.id === movieId).fileQualities).toEqual(["2160p"]);
      const detail = (await request("GET", `/api/v1/acquisition/managed/movie/${movieId}`)).json();
      expect(detail.files[0].quality).toBe("2160p");
      expect((await catalog.get("measured"))?.quality).toBe("unknown");
    } finally { await catalog.delete("measured"); }
  });

  it("defaults legacy and new movies and leaves series responses unchanged", async () => {
    for (const id of ["legacy", movieId]) {
      expect((await request("GET", `/api/v1/acquisition/managed/movie/${id}`)).json().item.wantedVersionProfileIds).toEqual(["default"]);
      expect((await movies().invoke("get-movie", { movieId: id }) as Record<string, unknown>).wantedVersionProfileIds).toEqual(["default"]);
    }
    const items = (await request("GET", "/api/v1/acquisition/managed")).json().items;
    expect(items.find((item: any) => item.id === movieId).wantedVersionProfileIds).toEqual(["default"]);
    expect(items.find((item: any) => item.id === seriesItemId)).not.toHaveProperty("wantedVersionProfileIds");
    expect((await request("GET", `/api/v1/acquisition/managed/series/${seriesItemId}`)).json().item).not.toHaveProperty("wantedVersionProfileIds");
  });

  it("updates assignments, restores them after plugin restart and blocks deletion with the title count", async () => {
    const id = await createProfile();
    for (const title of ["legacy", movieId]) {
      expect((await request("PATCH", `/api/v1/acquisition/managed/movie/${title}`, { wantedVersionProfileIds: ["default", id] })).statusCode).toBe(200);
    }
    await supervisor.unmount(moviesId);
    await supervisor.mount(movieManifest, {});
    const response = await request("GET", `/api/v1/acquisition/managed/movie/${movieId}`);
    expect(response.json().item.wantedVersionProfileIds).toEqual(["default", id]);
    const blocked = await request("DELETE", `/api/v1/version-profiles/${id}`);
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({ inUseCount: 2, error: "Version profile is used by 2 title(s), 0 pending job(s), and 0 installed file(s)." });
    for (const title of ["legacy", movieId]) await request("PATCH", `/api/v1/acquisition/managed/movie/${title}`, { wantedVersionProfileIds: ["default"] });
    expect((await request("DELETE", `/api/v1/version-profiles/${id}`)).statusCode).toBe(200);
  });

  it("validates assignments and protects updates with admin and CSRF", async () => {
    const path = `/api/v1/acquisition/managed/movie/${movieId}`;
    for (const ids of [["missing"], [], ["default", "default"], [""]]) {
      expect((await request("PATCH", path, { wantedVersionProfileIds: ids })).statusCode).toBe(400);
    }
    expect((await request("PATCH", path, { wantedVersionProfileIds: ["default"] }, viewer)).statusCode).toBe(403);
    expect((await request("PATCH", path, { wantedVersionProfileIds: ["default"] }, { cookie: admin.cookie! })).statusCode).toBe(403);
    expect((await request("PATCH", `/api/v1/acquisition/managed/series/${seriesItemId}`, { wantedVersionProfileIds: ["default"] })).statusCode).toBe(400);
    expect((await request("PATCH", `/api/v1/acquisition/managed/series/${seriesItemId}`, { monitored: false })).statusCode).toBe(200);
    expect((await container.resolve(seriesCap).invoke("get-series", { seriesId: seriesItemId }) as Record<string, unknown>)).not.toHaveProperty("wantedVersionProfileIds");
  });

  it("supports assignments when adding movies and rejects unknown IDs before creating a title", async () => {
    const id = await createProfile();
    const body = { kind: "movie", externalId: "42", provider: "fixture", title: "API Movie", year: 2024, wantedVersionProfileIds: [id] };
    const invalid = await request("POST", "/api/v1/acquisition/managed", { ...body, wantedVersionProfileIds: ["missing"] });
    expect(invalid.statusCode).toBe(400);
    const added = await request("POST", "/api/v1/acquisition/managed", body);
    expect(added.statusCode).toBe(201);
    expect(added.json().item.wantedVersionProfileIds).toEqual([id]);
    const duplicate = await request("POST", "/api/v1/acquisition/managed", { kind: "movie", externalId: "42", provider: "fixture", title: "API Movie" });
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json().item.wantedVersionProfileIds).toEqual([id]);
    expect((await request("DELETE", `/api/v1/version-profiles/${id}`)).json().inUseCount).toBe(1);
  });

  it("creates a movie with the default assignment when the API list is missing", async () => {
    const response = await request("POST", "/api/v1/acquisition/managed", { kind: "movie", externalId: "43", provider: "fixture", title: "Default Movie" });
    expect(response.statusCode).toBe(201);
    expect(response.json().item.wantedVersionProfileIds).toEqual(["default"]);
  });

  it("serializes deletion with an assignment that waits for plugin IPC", async () => {
    const id = await createProfile();
    const provider = movies(), invoke = provider.invoke;
    let release!: () => void, entered!: () => void, released = false, earlyRead = false;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    provider.invoke = async (operation, payload) => {
      if (operation === "update-movie") { entered(); await held; }
      if (operation === "list-movies" && !released) earlyRead = true;
      return invoke(operation, payload);
    };
    try {
      const update = request("PATCH", `/api/v1/acquisition/managed/movie/${movieId}`, { wantedVersionProfileIds: [id] }).then(result => result);
      await started;
      // Authorization must complete without waiting for the administrator's lock.
      expect((await request("POST", "/api/v1/version-profiles", profileBody, viewer)).statusCode).toBe(403);
      const deletion = request("DELETE", `/api/v1/version-profiles/${id}`).then(result => result);
      await request("GET", `/api/v1/version-profiles/${id}`);
      released = true; release();
      expect((await update).statusCode).toBe(200);
      expect((await deletion).statusCode).toBe(409);
      expect(earlyRead).toBe(false);
    } finally { release(); provider.invoke = invoke; }
  });

  it("fails profile deletion closed while movie state is unavailable", async () => {
    const id = await createProfile();
    await supervisor.unmount(moviesId);
    try {
      expect((await request("DELETE", `/api/v1/version-profiles/${id}`)).statusCode).toBe(503);
      expect((await new VersionProfiles(db).get(id)).id).toBe(id);
    } finally { await supervisor.mount(movieManifest, {}); }
  });
});

it("defaults importer plans, results and durable records without changing replacement keys", async () => {
  const id = "dev.tantalar.plugin.library", capability = "dev.tantalar.capability.importer";
  const importerManifest = manifest(id, capability, "plugins/library/dist/plugin.js");
  const config = { importRoots: [directory] };
  await supervisor.mount(importerManifest, config);
  const sourcePath = join(directory, "source.mkv");
  await writeFile(sourcePath, "legal fixture bytes");
  const payload = { itemKey: "movie-import", sourcePath, title: "Default Import", kind: "movie", year: 2024, quality: "1080p" };
  const provider = () => container.resolve(capability);
  expect((await provider().invoke("review-import", payload) as Record<string, unknown>).versionId).toBe("default");
  expect(await provider().invoke("import", payload)).toMatchObject({ versionId: "default", upgraded: false, deduplicated: false });
  await supervisor.unmount(id);
  await supervisor.mount(importerManifest, config);
  expect(await provider().invoke("import", payload)).toMatchObject({ versionId: "default", deduplicated: true });
  expect((await provider().invoke("library", {}) as { items: any[] }).items[0].versionId).toBe("default");
  expect((await provider().invoke("history", { itemKey: payload.itemKey }) as { history: any[] }).history[0].versionId).toBe("default");
});


const catalogFile = async (path: string, itemKey: string, versionId = "default", destination = libraryId) => {
  await writeFile(path, `fixture bytes for ${path}`);
  return (await new MediaCatalogRepository(db).put({ libraryId: destination, itemKey, versionId, path, quality: "1080p", method: "existing", sourceHash: path })).record;
};

describe("version management safety", () => {
  it("keeps administrator version badges across catalog pages and filters", async () => {
    const id = await createProfile();
    const movie = String((await movies().invoke("add-movie", { title: "Badge movie", year: 2024, wantedVersionProfileIds: ["default", id] }) as any).movieId);
    const regular = await catalogFile(join(directory, "shown-badge-a-default.mkv"), movie);
    const custom = await catalogFile(join(directory, "shown-badge-z-custom.mkv"), movie, id);
    for (const search of ["shown-badge", "shown-badge-a-default"]) {
      const page = await request("GET", `/api/v1/catalog/page?page=1&pageSize=1&sort=path&dir=asc&search=${search}`);
      expect(page.statusCode).toBe(200);
      expect(page.json().items).toMatchObject([{ fileId: regular.fileId, versionId: "default", showVersionBadge: true }]);
    }
    const second = await request("GET", "/api/v1/catalog/page?page=2&pageSize=1&sort=path&dir=asc&search=shown-badge");
    expect(second.json().items).toMatchObject([{ fileId: custom.fileId, showVersionBadge: true }]);
  });

  it("blocks deleting a deselected profile while a pending job references it", async () => {
    const id = await createProfile();
    const job = (await new DownloadJobStore(db).create({ itemKey: "pending-movie", versionId: id, title: "Pending", source: "usenet", providerPluginId: "fixture", providerJobId: id, sourceRef: `sha256:${"a".repeat(64)}` })).record;
    const response = await request("DELETE", `/api/v1/version-profiles/${id}`);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ inUseCount: 0, jobCount: 1, fileCount: 0 });
    // Completed downloads still need the profile until import finishes.
    await db.updateTable("download_jobs").set({ state: "completed" }).where("jobId", "=", job.jobId).execute();
    expect((await request("DELETE", `/api/v1/version-profiles/${id}`)).statusCode).toBe(409);
    await db.updateTable("download_jobs").set({ importHandoffPath: "/imported" }).where("jobId", "=", job.jobId).execute();
    expect((await request("DELETE", `/api/v1/version-profiles/${id}`)).statusCode).toBe(200);
  });

  it("blocks deleting a deselected profile while an installed file references it", async () => {
    const id = await createProfile();
    const file = await catalogFile(join(directory, "retained.mkv"), "retained-movie", id);
    const response = await request("DELETE", `/api/v1/version-profiles/${id}`);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ inUseCount: 0, jobCount: 0, fileCount: 1 });
    await new MediaCatalogRepository(db).delete(file.fileId);
    expect((await request("DELETE", `/api/v1/version-profiles/${id}`)).statusCode).toBe(200);
  });

  it("manually matches separate files to wanted versions and refuses another version's file", async () => {
    const id = await createProfile();
    const movie = String((await movies().invoke("add-movie", { title: "Match movie", year: 2024, destinationLibraryId: libraryId, wantedVersionProfileIds: ["default", id] }) as any).movieId);
    const regular = await catalogFile(join(directory, "match-default.mkv"), "existing:default");
    const custom = await catalogFile(join(directory, "match-custom.mkv"), "existing:custom");
    const path = `/api/v1/acquisition/managed/movie/${movie}/match`;
    expect((await request("POST", path, { fileId: regular.fileId })).statusCode).toBe(200);
    expect((await request("POST", path, { fileId: custom.fileId, versionId: id })).statusCode).toBe(200);
    expect((await request("POST", path, { fileId: regular.fileId, versionId: id })).statusCode).toBe(409);
    expect((await request("POST", path, { fileId: custom.fileId })).statusCode).toBe(409);
    expect((await request("POST", path, { fileId: custom.fileId, versionId: "missing" })).statusCode).toBe(400);
    const detail = (await request("GET", `/api/v1/acquisition/managed/movie/${movie}`)).json();
    expect(detail.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ fileId: regular.fileId, versionId: "default", versionName: "Default", showVersionBadge: true }),
      expect.objectContaining({ fileId: custom.fileId, versionId: id, versionName: profileBody.name, showVersionBadge: true }),
    ]));
    const movieRecord = await movies().invoke("get-movie", { movieId: movie }) as any;
    expect(movieRecord.versionAcquisitions.default.acquiredGuid).toBe(`file:${regular.fileId}`);
    expect(movieRecord.versionAcquisitions[id].acquiredGuid).toBe(`file:${custom.fileId}`);
  });

  it("assigns scanned files per version, honors library overrides, and keeps occupied assignments", async () => {
    const root = join(directory, "scan"); await mkdir(root);
    const bus = new EventBus(db);
    const library = new LibraryService({ bus, libraries: new LibraryRepository(db), mediaCatalog: new MediaCatalogRepository(db) });
    const destination = await library.create({ name: "Scanned movies", rootPath: root, kind: "movie" });
    const id = await createProfile();
    await request("PUT", `/api/v1/version-profiles/${id}`, { ...profileBody, destinationLibraryId: destination.id });
    const movie = String((await movies().invoke("add-movie", { title: "Scan movie", year: 2024, destinationLibraryId: libraryId, wantedVersionProfileIds: ["default", id] }) as any).movieId);
    await writeFile(join(root, "Scan movie (2024).mkv"), "scanned movie fixture");
    await library.rescan(destination.id);
    const [file] = await library.catalogList(destination.id);
    const path = `/api/v1/acquisition/managed/movie/${movie}/match`;
    expect((await request("POST", path, { fileId: file!.fileId })).statusCode).toBe(409);
    expect((await request("POST", path, { fileId: file!.fileId, versionId: id })).statusCode).toBe(200);
    await writeFile(join(root, "Scan movie extra.mkv"), "second scanned fixture");
    await library.rescan(destination.id);
    const extra = (await library.catalogList(destination.id)).find(row => row.fileId !== file!.fileId)!;
    expect((await request("POST", path, { fileId: extra.fileId, versionId: id })).statusCode).toBe(409);
    expect((await new MediaCatalogRepository(db).get(file!.fileId))?.versionId).toBe(id);
    expect((await new MediaCatalogRepository(db).get(extra.fileId))?.itemKey).toMatch(/^existing:/);
    // The automatic scan path shares these checks and refuses an occupied version.
    const scanContainer = new ServiceContainer();
    scanContainer.register({ pluginId: "metadata", capability: "dev.tantalar.capability.metadata-provider", invoke: async () => ({ candidates: [{ kind: "movie", name: "Scan movie", year: 2024, provider: "fixture", externalId: "scan" }] }) });
    const original = await movies().invoke("get-movie", { movieId: movie }) as any;
    scanContainer.register({ pluginId: "movies", capability: moviesCap, invoke: async (op, payload) => op === "list-movies" ? { movies: [{ ...original, provider: "fixture", externalId: "scan" }] } : movies().invoke(op, payload) });
    await expect(identifyCatalogFile(scanContainer, "Scan movie (2024).mkv", destination.id, "movie", { db, fileId: extra.fileId, versionId: id })).rejects.toThrow("already has a file");
  });

  it("previews and applies version-aware renames in the file's current library", async () => {
    const root = join(directory, "rename"); await mkdir(root);
    const bus = new EventBus(db);
    const library = new LibraryService({ bus, libraries: new LibraryRepository(db), mediaCatalog: new MediaCatalogRepository(db) });
    const destination = await library.create({ name: "Rename movies", rootPath: root, kind: "movie" });
    const id = await createProfile();
    const movie = String((await movies().invoke("add-movie", { title: "Rename movie", year: 2024, wantedVersionProfileIds: ["default", id] }) as any).movieId);
    const regular = await catalogFile(join(root, "old-default.mkv"), movie, "default", destination.id);
    const custom = await catalogFile(join(root, "old-custom.mkv"), movie, id, destination.id);
    const jobs = new DownloadJobStore(db);
    const sourceRef = `sha256:${"b".repeat(64)}`;
    const imported = (await jobs.create({ itemKey: movie, versionId: id, title: "Rename movie", source: "torrent",
      providerPluginId: "fixture", providerJobId: "rename-import", sourceRef })).record;
    await jobs.updateProgress(imported.jobId, { state: "completed", progressPercent: 100, sizeBytes: 1 });
    await jobs.recordImportHandoff(imported.jobId, custom.path);
    await jobs.remove(imported.jobId);
    const maintenance = new FileMaintenance(db, library, container, scheduler, bus);
    const plan = await maintenance.preview(destination.id, "rename");
    expect(plan.items.map(row => row.error)).toEqual([undefined, undefined]);
    expect(plan.items.find(row => row.fileId === regular.fileId)?.destination).toBe("Rename movie (2024)/Rename movie (2024) 1080p.mkv");
    expect(plan.items.find(row => row.fileId === custom.fileId)?.destination).toBe(`Rename movie (2024)/Rename movie (2024) 1080p - ${profileBody.name}.mkv`);
    // An override edit affects new imports only. The reviewed rename stays in this library.
    await request("PUT", `/api/v1/version-profiles/${id}`, { ...profileBody, destinationLibraryId: libraryId });
    await scheduler.declareJob(`core.library.${destination.id}`, "rename", "every 1h", context => maintenance.run(destination.id, "rename", context.runId, context.input?.planToken as string));
    await maintenance.apply(plan.token); await scheduler.drain();
    for (const row of plan.items) expect(await readFile(join(root, row.destination), "utf8")).toContain("fixture bytes");
    const rows = await library.catalogList(destination.id);
    expect(rows.map(row => row.libraryId)).toEqual([destination.id, destination.id]);
    expect(rows.find(row => row.fileId === custom.fileId)?.path).toContain(` - ${profileBody.name}.mkv`);
    expect(await jobs.siblingSourceRefs(movie)).toEqual([sourceRef]);
  });

  it("blocks rename previews when two version names map to one sanitized path", async () => {
    const root = join(directory, "rename-collision"); await mkdir(root);
    const library = new LibraryService({ bus: new EventBus(db), libraries: new LibraryRepository(db), mediaCatalog: new MediaCatalogRepository(db) });
    const destination = await library.create({ name: "Collision movies", rootPath: root, kind: "movie" });
    const versions = new VersionProfiles(db);
    const first = await versions.save({ ...profileBody, name: "4K/HDR" });
    // Legacy documents can predate name uniqueness validation.
    const second = { ...first, id: "legacy-name-alias", name: "4K HDR" };
    await new PluginDocumentStore(db).put("dev.tantalar.core.version-profiles", second.id, second);
    const movie = String((await movies().invoke("add-movie", { title: "Collision movie", year: 2024, wantedVersionProfileIds: [first.id, second.id] }) as any).movieId);
    await catalogFile(join(root, "first.mkv"), movie, first.id, destination.id);
    await catalogFile(join(root, "second.mkv"), movie, second.id, destination.id);
    const maintenance = new FileMaintenance(db, library, container, scheduler, new EventBus(db));
    const plan = await maintenance.preview(destination.id, "rename");
    // Both files carry the error, so a selected subset cannot apply either one.
    expect(plan.items.filter(row => row.error)).toHaveLength(2);
    expect(plan.items.find(row => row.error)?.error).toContain("same destination");
    await expect(maintenance.apply(plan.token, [plan.items[0]!.fileId])).rejects.toThrow("Resolve preview errors in the selected files");
    await expect(maintenance.apply(plan.token)).rejects.toThrow("Resolve preview errors");
  });
});


it("includes every installed version in legacy naming previews with its profile suffix", async () => {
  const id = await createProfile();
  const importer = container.resolve("dev.tantalar.capability.importer");
  const itemKey = "movie-legacy-preview";
  for (const versionId of ["default", id]) {
    const sourcePath = join(directory, `legacy-preview-${versionId}.mkv`);
    await writeFile(sourcePath, `preview fixture ${versionId}`);
    await importer.invoke("import", { itemKey, versionId, versionName: profileBody.name, sourcePath, destinationRoot: directory, quality: "1080p", title: "Legacy preview", year: 2024, kind: "movie" });
  }
  const preview = await importer.invoke("rename-plan", { scheme: "default", versionNames: { [id]: profileBody.name } }) as { plan: Array<{ itemKey: string; versionId: string; newPath: string; error?: string }> };
  const versions = preview.plan.filter(row => row.itemKey === itemKey);
  expect(versions).toHaveLength(2);
  expect(versions.every(row => !row.error)).toBe(true);
  expect(new Set(versions.map(row => row.newPath)).size).toBe(2);
  expect(versions.find(row => row.versionId === id)?.newPath).toContain(` - ${profileBody.name}.mkv`);
  expect(versions.find(row => row.versionId === "default")?.newPath).not.toContain(" - Standard 1080p");
});


it("rejects profile names with the same sanitized, case-folded filename", async () => {
  for (const [name, alias] of [["Archive", "archive."], ["Cinema/HDR", "Cinema:HDR"], ["Default.", "default"]]) {
    if (name !== "Default.") {
      const created = await request("POST", "/api/v1/version-profiles", { ...profileBody, name });
      expect(created.statusCode).toBe(201);
      const id = created.json().profile.id;
      expect((await request("PUT", `/api/v1/version-profiles/${id}`, { ...profileBody, name })).statusCode).toBe(200);
      expect((await request("POST", "/api/v1/version-profiles", { ...profileBody, name: alias })).statusCode).toBe(409);
      expect((await request("DELETE", `/api/v1/version-profiles/${id}`)).statusCode).toBe(200);
    } else {
      expect((await request("POST", "/api/v1/version-profiles", { ...profileBody, name })).statusCode).toBe(409);
    }
  }
  // The legacy profiles already map to the same filename.
  expect((await request("POST", "/api/v1/version-profiles", { ...profileBody, name: "4K:HDR" })).statusCode).toBe(409);
});

describe("preset version profiles", () => {
  const names = async (profiles: VersionProfiles) => (await profiles.list()).map(profile => profile.name);
  const fresh = async (run: (profiles: VersionProfiles, database: Kysely<Db>) => Promise<void>) => {
    const folder = await mkdtemp(join(tmpdir(), "tantalar-presets-"));
    const database = await openDatabase({ dialect: "sqlite", sqlitePath: join(folder, "test.db") });
    try { await migrate(database); await run(new VersionProfiles(database), database); }
    finally { await database.destroy(); await rm(folder, { recursive: true, force: true }); }
  };
  const quality = defaultQualityConfiguration().profiles[2]!;

  it("searches for a preset copy only after a movie selects it", async () => {
    const versions = new VersionProfiles(db);
    const movie = String((await movies().invoke("add-movie", { title: "Preset movie", year: 2024 }) as any).movieId);
    const wanted = async () => (await listManagedWanted(container, versions)).filter(item => item.itemKey === movie).map(item => item.versionId);
    expect(await wanted()).toEqual(["default"]);
    expect((await listManagedWanted(container, versions)).some(item => item.versionId?.startsWith("preset-"))).toBe(false);
    expect((await request("PATCH", `/api/v1/acquisition/managed/movie/${movie}`, { wantedVersionProfileIds: ["default", "preset-4k"] })).statusCode).toBe(200);
    expect(await wanted()).toEqual(["default", "preset-4k"]);
    expect((await request("DELETE", "/api/v1/version-profiles/preset-4k")).json()).toMatchObject({ inUseCount: 1 });
    expect((await request("PATCH", `/api/v1/acquisition/managed/movie/${movie}`, { wantedVersionProfileIds: ["default"] })).statusCode).toBe(200);
  });

  it("reads without writing, then stores an edit under the same ID and position", () => fresh(async (versions, database) => {
    await versions.list();
    expect((await versions.get("preset-4k")).name).toBe("4K");
    expect(await database.selectFrom("plugin_documents").selectAll().execute()).toEqual([]);
    const custom = await versions.save({ name: "Archive", qualityProfile: quality });
    await versions.save({ name: "Cinema", qualityProfile: quality }, "preset-1080p");
    expect((await versions.get("preset-1080p")).name).toBe("Cinema");
    expect((await versions.list()).map(profile => profile.id)).toEqual(["default", "preset-1080p", "preset-4k", custom.id]);
  }));

  it("keeps a deleted preset deleted, before and after an edit", () => fresh(async (versions, database) => {
    await versions.delete("preset-1080p", 0);
    await versions.save({ name: "Cinema", qualityProfile: quality }, "preset-4k");
    await versions.delete("preset-4k", 0);
    expect(await names(new VersionProfiles(database))).toEqual(["Default"]);
    await expect(versions.get("preset-4k")).rejects.toMatchObject({ statusCode: 404 });
    await expect(versions.validateIds(["preset-4k"])).rejects.toMatchObject({ statusCode: 400 });
    expect((await versions.save({ name: "4K", qualityProfile: quality })).id).not.toBe("preset-4k");
  }));

  it("never adds a second profile with the name of an existing one", () => fresh(async (versions, database) => {
    // An installation from before the presets already has its own 4K profile.
    await new PluginDocumentStore(database).put("dev.tantalar.core.version-profiles", "mine", { id: "mine", name: "4k", qualityProfile: quality });
    expect(await names(versions)).toEqual(["Default", "1080p", "4k"]);
    await expect(versions.get("preset-4k")).rejects.toMatchObject({ statusCode: 404 });
    await expect(versions.save({ name: "1080P", qualityProfile: quality })).rejects.toMatchObject({ statusCode: 409 });
    await versions.delete("mine", 0);
    expect(await names(versions)).toEqual(["Default", "1080p"]);
  }));
});
