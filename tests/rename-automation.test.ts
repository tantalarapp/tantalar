import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { LibraryRepository, MediaCatalogRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { buildServer } from "../apps/server/src/http.js";
import { LibraryService } from "../apps/server/src/library.js";
import { registerLibraryJobs } from "../apps/server/src/runtime-jobs.js";

vi.mock("node:fs/promises", async original => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, readdir: vi.fn(real.readdir) };
});

// Recurring and selected bulk renames, with temporary libraries and the real library, movie and series plugins.

const importer = "dev.tantalar.capability.importer";
const manifest = (id: string, capability: string, entry: string) => ({ id, version: "0.1.0", protocolVersion: 1,
  provides: [capability], requires: [], subscriptions: [], entry: { command: `node ${resolve(entry)}` } });
let kernel: Kernel, app: Awaited<ReturnType<typeof buildServer>>, root: string, movieRoot: string, tvRoot: string;
let admin: Record<string, string>, viewer: Record<string, string>;
let libraryId: string, tvId: string, otherId: string, movieId: string, seriesId: string;
let library: LibraryService, stopJobs: () => Promise<void>;
let refreshed: string[][];
const ids: Record<string, string> = {};
const catalog = () => new MediaCatalogRepository(kernel.db);
const autoKey = (id: string) => `core.library.${id}::auto-rename`;

async function file(libraryRoot: string, libId: string, name: string, relativePath: string, itemKey: string, imported?: { method: "hardlink" | "existing"; sourceHash: string }) {
  const path = join(libraryRoot, relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `video ${name}`);
  ids[name] = (await catalog().put({ libraryId: libId, itemKey, path, quality: "1080p", method: imported?.method ?? "existing", sourceHash: imported?.sourceHash ?? name })).record.fileId;
  return path;
}
const pathOf = async (name: string) => (await catalog().get(ids[name]!))!.path;
async function settings(payload: Record<string, unknown>, headers = admin) {
  if (payload.enabled && !("templates" in payload)) {
    const { schemes } = await kernel.container.resolve(importer).invoke("list-schemes", {}) as {
      schemes: Array<{ name: string; movieTemplate: string; episodeTemplate: string }>;
    };
    const scheme = schemes.find(entry => entry.name === payload.scheme);
    if (scheme) payload = { ...payload, templates: { movieTemplate: scheme.movieTemplate, episodeTemplate: scheme.episodeTemplate } };
  }
  return app.inject({ method: "PUT", url: "/api/v1/jobs/rename-settings", headers, payload });
}
const preview = (payload: Record<string, unknown>) => app.inject({ method: "POST", url: "/api/v1/jobs/file-preview", headers: admin, payload: { libraryId: tvId, kind: "rename", ...payload } });
const latestRun = async (key: string) => (await kernel.scheduler.listRuns(key)).runs[0]!;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "tantalar-rename-auto-")));
  kernel = await boot({ env: {}, skipConfigPlugins: true,
    cliOverrides: { database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  kernel.scheduler.stop();
  await kernel.scheduler.drain();
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.movies", "dev.tantalar.capability.automation.movies", "plugins/movies/dist/plugin.js"), {});
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.series", "dev.tantalar.capability.automation.series", "plugins/series/dist/plugin.js"), {});
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.library", importer, "plugins/library/dist/plugin.js"), {});
  const libraries = new LibraryRepository(kernel.db);
  movieRoot = join(root, "movies"); tvRoot = join(root, "tv");
  for (const dir of [movieRoot, tvRoot, join(root, "other")]) await mkdir(dir);
  libraryId = (await libraries.create({ name: "Movies", kind: "movie", rootPath: movieRoot })).id;
  tvId = (await libraries.create({ name: "TV", kind: "series", rootPath: tvRoot })).id;
  otherId = (await libraries.create({ name: "Other", kind: "movie", rootPath: join(root, "other") })).id;
  movieId = (await kernel.container.resolve("dev.tantalar.capability.automation.movies").invoke("add-movie", { title: "Arrival", year: 2016, monitored: true }) as { movieId: string }).movieId;
  seriesId = (await kernel.container.resolve("dev.tantalar.capability.automation.series").invoke("add-series", { name: "The Office", year: 2005,
    episodes: [1, 2, 3, 4].map(episode => ({ season: 4, episode, title: `Episode ${episode}` })) }) as { seriesId: string }).seriesId;
  refreshed = [];
  let batch: string[] = [];
  library = new LibraryService({ bus: kernel.bus, libraries, mediaCatalog: catalog(),
    onCatalogUpsert: async (record, _library, scanning) => { if (scanning) batch.push(record.fileId); },
    onScanEnd: async () => { refreshed.push(batch); batch = []; } });
  stopJobs = await registerLibraryJobs(kernel.scheduler, library, kernel.container, kernel.bus, kernel.db);
  const session = async (name: string, role: "admin" | "viewer") => {
    const created = await kernel.auth.createSession(await kernel.auth.createUser(name, "fixture-password", role));
    return { cookie: `tantalar_session=${created.token}; tantalar_csrf=${created.csrfToken}`, "x-csrf-token": created.csrfToken };
  };
  admin = await session("admin", "admin");
  viewer = await session("viewer", "viewer");
  app = await buildServer({ auth: kernel.auth, db: kernel.db, bus: kernel.bus, supervisor: kernel.supervisor, container: kernel.container,
    library, ready: () => true, ops: { auth: kernel.auth, db: kernel.db, bus: kernel.bus, supervisor: kernel.supervisor,
      container: kernel.container, ready: () => true, dataDir: root, scheduler: kernel.scheduler } });
});
afterEach(async () => {
  await app?.close();
  await stopJobs?.();
  await kernel?.scheduler.drain();
  await kernel?.shutdown();
  if (root) await rm(root, { recursive: true, force: true });
});

describe("rename settings", () => {
  it("are off by default, admin-only, CSRF-checked, and the only way to turn on the daily job", async () => {
    const get = await app.inject({ url: `/api/v1/jobs/rename-settings?libraryId=${libraryId}`, headers: admin });
    expect(get.json()).toEqual({ libraryId, enabled: false, scheme: "default", time: "04:00" });
    expect((await app.inject({ url: `/api/v1/jobs/rename-settings?libraryId=${libraryId}`, headers: viewer })).statusCode).toBe(403);
    expect((await app.inject({ url: "/api/v1/jobs/rename-settings?libraryId=missing", headers: admin })).statusCode).toBe(404);
    const body = { libraryId, enabled: true, scheme: "default", time: "05:30" };
    expect((await settings(body, { cookie: admin.cookie! })).statusCode).toBe(403);
    expect((await settings(body, viewer)).statusCode).toBe(403);
    expect((await settings({ ...body, time: "24:00" })).statusCode).toBe(400);
    expect((await settings({ ...body, scheme: "missing" })).statusCode).toBe(400);
    const job = async () => (await kernel.scheduler.listJobs()).find(row => row.jobKey === autoKey(libraryId))!;
    expect(await job()).toMatchObject({ enabled: 0, nextRunAt: null, protected: true });

    // The regular job controls cannot turn it on.
    const patch = await app.inject({ method: "PATCH", url: `/api/v1/jobs/${encodeURIComponent(autoKey(libraryId))}`, headers: admin, payload: { enabled: true } });
    expect(patch.statusCode).toBe(409);
    expect(patch.json().error).toContain("Media > Matching > Rename");

    // Another admin edited the scheme while the confirmation dialog was open.
    const stale = await settings({ ...body, templates: { episodeTemplate: "{series}", movieTemplate: "Films/{title}" } });
    expect(stale.statusCode).toBe(409);
    expect((await settings({ ...body, templates: undefined })).statusCode).toBe(400);
    expect(await job()).toMatchObject({ enabled: 0, nextRunAt: null });
    expect((await settings(body)).json()).toEqual(body);
    expect(await job()).toMatchObject({ enabled: 1, schedule: "daily 05:30" });
    expect((await job()).nextRunAt).toMatch(/T05:30:00/);
    expect((await app.inject({ url: `/api/v1/jobs/rename-settings?libraryId=${libraryId}`, headers: admin })).json()).toEqual(body);
    await settings({ ...body, enabled: false });
    expect(await job()).toMatchObject({ enabled: 0, nextRunAt: null });
  });
});

describe("rename without an approved preview", () => {
  it("names the page where a person can approve one", async () => {
    await kernel.scheduler.runNow(`core.library.${libraryId}::rename`);
    const run = await latestRun(`core.library.${libraryId}::rename`);
    expect(run).toMatchObject({ state: "blocked", outcome: "Create and approve a rename preview in Media > Matching > Rename." });
  });
});

describe("automatic renames", () => {
  beforeEach(async () => {
    await file(movieRoot, libraryId, "movie", "arrival.mkv", movieId);
    await file(tvRoot, tvId, "e1", "office/e1.mkv", `${seriesId}:S04E01`);
    await file(tvRoot, tvId, "e2", "office/e2.mkv", `${seriesId}:S04E02`);
    // Two files of one episode and version: a suspected duplicate.
    await file(tvRoot, tvId, "dupA", "dup/a.mkv", `${seriesId}:S04E03`);
    await file(tvRoot, tvId, "dupB", "dup/b.mkv", `${seriesId}:S04E03`);
    // An external subtitle shares the name.
    await file(tvRoot, tvId, "sidecar", "sub/e4.mkv", `${seriesId}:S04E04`);
    await writeFile(join(tvRoot, "sub", "e4.en.srt"), "subtitle");
    // An episode that the series metadata does not have, and an unidentified file.
    await file(tvRoot, tvId, "unknownEpisode", "office/e9.mkv", `${seriesId}:S04E09`);
    await file(tvRoot, tvId, "unidentified", "loose.mkv", "existing:loose");
  });

  it("moves only files that pass every check, and leaves review cases in place", async () => {
    await settings({ libraryId: tvId, enabled: true, scheme: "default", time: "04:00" });
    await kernel.scheduler.runNow(autoKey(tvId));
    const run = await latestRun(autoKey(tvId));
    expect(run.state).toBe("succeeded");
    const details = JSON.parse(run.details!);
    expect(details.counts).toEqual({ renamed: 2, unchanged: 0, review: 4, failed: 0, deferred: 0 });
    expect(details.reasons.join("\n")).toContain("Suspected duplicate");
    expect(details.reasons.join("\n")).toContain("Sidecar files");
    expect(details.reasons.join("\n")).toContain("Metadata is incomplete");
    expect(await pathOf("e1")).toBe(join(tvRoot, "The Office", "Season 04", "The Office S04E01 1080p.mkv"));
    expect(existsSync(await pathOf("e1"))).toBe(true);
    expect(existsSync(join(tvRoot, "office", "e1.mkv"))).toBe(false);
    for (const [name, path] of [["dupA", "dup/a.mkv"], ["dupB", "dup/b.mkv"], ["sidecar", "sub/e4.mkv"], ["unknownEpisode", "office/e9.mkv"], ["unidentified", "loose.mkv"]]) {
      expect(await pathOf(name!)).toBe(join(tvRoot, path!));
      expect(existsSync(join(tvRoot, path!))).toBe(true);
    }
    expect(await readdir(join(tvRoot, "sub"))).toEqual(["e4.en.srt", "e4.mkv"]);
    // One serving refresh for the run, with the renamed files only.
    expect(refreshed).toEqual([[ids.e1, ids.e2].sort()]);
    // Another library is unchanged.
    expect(await pathOf("movie")).toBe(join(movieRoot, "arrival.mkv"));

    // A second run finds nothing to change.
    await kernel.scheduler.runNow(autoKey(tvId));
    expect(JSON.parse((await latestRun(autoKey(tvId))).details!).counts).toMatchObject({ renamed: 0, unchanged: 2 });
    expect(refreshed).toHaveLength(1);
  });

  it("skips imported files with the same content and version, also when they name different items", async () => {
    const add = async (title: string, year: number) => (await kernel.container.resolve("dev.tantalar.capability.automation.movies").invoke("add-movie", { title, year, monitored: true }) as { movieId: string }).movieId;
    await rm(join(movieRoot, "arrival.mkv"));
    await kernel.db.deleteFrom("media_catalog").where("fileId", "=", ids.movie!).execute();
    await file(movieRoot, libraryId, "copyA", "a.mkv", movieId, { method: "hardlink", sourceHash: "same-bytes" });
    await file(movieRoot, libraryId, "copyB", "b.mkv", await add("Contact", 1997), { method: "hardlink", sourceHash: "same-bytes" });
    // A path identity of an existing file is not a content hash.
    await file(movieRoot, libraryId, "scanned", "c.mkv", await add("Heat", 1995), { method: "existing", sourceHash: "same-bytes" });
    await settings({ libraryId, enabled: true, scheme: "default", time: "04:00" });
    await kernel.scheduler.runNow(autoKey(libraryId));
    const details = JSON.parse((await latestRun(autoKey(libraryId))).details!);
    expect(details.counts).toMatchObject({ renamed: 1, review: 2 });
    expect(details.reasons.filter((reason: string) => reason.includes("Media > Matching > File issues"))).toHaveLength(2);
    expect(await pathOf("copyA")).toBe(join(movieRoot, "a.mkv"));
    expect(await pathOf("copyB")).toBe(join(movieRoot, "b.mkv"));
    expect(await pathOf("scanned")).toBe(join(movieRoot, "Heat (1995)", "Heat (1995) 1080p.mkv"));
  });

  it("never runs while the settings are off, even when the job row is forced on", async () => {
    await kernel.db.updateTable("scheduler_jobs").set({ enabled: 1, nextRunAt: "2020-01-01T00:00:00Z" }).where("jobKey", "=", autoKey(tvId)).execute();
    expect(await kernel.scheduler.tick()).toBe(1);
    expect(await latestRun(autoKey(tvId))).toMatchObject({ state: "skipped" });
    await kernel.scheduler.runNow(autoKey(tvId));
    expect(await latestRun(autoKey(tvId))).toMatchObject({ state: "skipped", outcome: expect.stringContaining("Media > Matching > Rename") });
    expect(await pathOf("e1")).toBe(join(tvRoot, "office", "e1.mkv"));
  });

  it("stops after a template change, including an overwritten default, until the settings are saved again", async () => {
    await settings({ libraryId: tvId, enabled: true, scheme: "default", time: "04:00" });
    await kernel.container.resolve(importer).invoke("set-scheme", { name: "default", episodeTemplate: "{series}/{series} {seasonPad2}x{episodePad2}", movieTemplate: "{title} ({year})" });
    await kernel.scheduler.runNow(autoKey(tvId));
    expect(await latestRun(autoKey(tvId))).toMatchObject({ state: "blocked", outcome: expect.stringContaining("changed after automatic renames were turned on") });
    expect(await pathOf("e1")).toBe(join(tvRoot, "office", "e1.mkv"));
    await settings({ libraryId: tvId, enabled: true, scheme: "default", time: "04:00" });
    await kernel.scheduler.runNow(autoKey(tvId));
    expect(await pathOf("e1")).toBe(join(tvRoot, "The Office", "The Office 04x01.mkv"));
  });

  it("keeps the original path when a required naming field is unavailable", async () => {
    await kernel.container.resolve(importer).invoke("set-scheme", { name: "codec", episodeTemplate: "{series} {episode}", movieTemplate: "{title} {codec}" });
    await settings({ libraryId, enabled: true, scheme: "codec", time: "04:00" });
    await kernel.scheduler.runNow(autoKey(libraryId));
    expect(await pathOf("movie")).toBe(join(movieRoot, "arrival.mkv"));
    expect(JSON.parse((await latestRun(autoKey(libraryId))).details!).counts).toMatchObject({ renamed: 0, review: 1 });
  });

  it("leaves versioned episodes and subtitle companions for review", async () => {
    await kernel.db.updateTable("media_catalog").set({ versionId: "extended" }).where("fileId", "=", ids.e1!).execute();
    await writeFile(join(tvRoot, "office", "e2 [English].srt"), "subtitles");
    await mkdir(join(movieRoot, "Subs"));
    await writeFile(join(movieRoot, "Subs", "arrival.en.srt"), "subtitles");
    for (const id of [tvId, libraryId]) {
      await settings({ libraryId: id, enabled: true, scheme: "default", time: "04:00" });
      await kernel.scheduler.runNow(autoKey(id));
      expect(JSON.parse((await latestRun(autoKey(id))).details!).counts.renamed).toBe(0);
    }
    expect(await pathOf("movie")).toBe(join(movieRoot, "arrival.mkv"));
    expect(await pathOf("e1")).toBe(join(tvRoot, "office", "e1.mkv"));
    expect(await pathOf("e2")).toBe(join(tvRoot, "office", "e2.mkv"));
  });

  it("skips a disabled library", async () => {
    await settings({ libraryId: tvId, enabled: true, scheme: "default", time: "04:00" });
    await kernel.db.updateTable("libraries").set({ enabled: 0 }).where("id", "=", tvId).execute();
    await kernel.scheduler.runNow(autoKey(tvId));
    expect(await latestRun(autoKey(tvId))).toMatchObject({ state: "skipped", outcome: "Library is disabled." });
    expect(await pathOf("e1")).toBe(join(tvRoot, "office", "e1.mkv"));
  });
});

describe("selected rename previews", () => {
  beforeEach(async () => {
    await file(tvRoot, tvId, "e1", "office/e1.mkv", `${seriesId}:S04E01`);
    await file(tvRoot, tvId, "e2", "office/e2.mkv", `${seriesId}:S04E02`);
    await file(tvRoot, tvId, "e3", "office/e3.mkv", `${seriesId}:S04E03`);
    await file(tvRoot, tvId, "loose", "loose.mkv", "existing:loose");
    await file(join(root, "other"), otherId, "foreign", "foreign.mkv", movieId);
  });

  it("previews only the supplied files or titles and refuses empty or wider scopes", async () => {
    const all = await preview({});
    expect(all.json().total).toBe(4);
    const files = await preview({ fileIds: [ids.e2, ids.e1, ids.e1] });
    expect(files.statusCode).toBe(200);
    expect(files.json().total).toBe(2);
    expect(files.json().items.map((item: { fileId: string }) => item.fileId)).toEqual([ids.e1, ids.e2].sort());
    expect(files.json().items).toContainEqual(expect.objectContaining({ fileId: ids.e1, source: "office/e1.mkv" }));
    const titles = await preview({ titles: [{ kind: "series", id: seriesId }] });
    expect(titles.json()).toMatchObject({ total: 3 });
    expect(titles.json().items).toHaveLength(3);
    expect((await preview({ titles: [{ kind: "series", id: seriesId }], page: 2 })).json()).toMatchObject({ total: 3, items: [] });

    for (const payload of [
      { fileIds: [] }, { titles: [] }, { fileIds: [ids.foreign] }, { fileIds: ["missing"] },
      { titles: [{ kind: "movie", id: movieId }] }, { titles: [{ kind: "series", id: "series-missing" }] },
      { fileIds: [ids.e1], titles: [{ kind: "series", id: seriesId }] },
      { fileIds: Array.from({ length: 101 }, (_, index) => `file-${index}`) },
      { kind: "recycle", fileIds: [ids.e1] },
    ]) expect((await preview(payload)).statusCode, JSON.stringify(payload).slice(0, 80)).toBe(400);
  });

  it("applies only the selected files of a preview with errors elsewhere, also on retry", async () => {
    // e3's destination is taken by a file that is not in the catalog.
    const taken = join(tvRoot, "The Office", "Season 04", "The Office S04E03 1080p.mkv");
    await mkdir(dirname(taken), { recursive: true });
    await writeFile(taken, "other bytes");
    const plan = (await preview({ titles: [{ kind: "series", id: seriesId }] })).json();
    expect(plan.items.find((item: { fileId: string }) => item.fileId === ids.e3).error).toBe("Destination already exists.");
    const apply = (payload: Record<string, unknown>) => app.inject({ method: "POST", url: "/api/v1/jobs/file-apply", headers: admin, payload: { token: plan.token, ...payload } });
    expect((await apply({})).statusCode).toBe(409);
    expect((await apply({ fileIds: [ids.e3] })).statusCode).toBe(409);
    expect((await apply({ fileIds: [ids.loose] })).statusCode).toBe(400);
    expect((await apply({ fileIds: [] })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/v1/jobs/file-apply", headers: { cookie: admin.cookie! }, payload: { token: plan.token, fileIds: [ids.e1] } })).statusCode).toBe(403);

    // e2 changes after the preview, so the run is partial.
    await writeFile(join(tvRoot, "office", "e2.mkv"), "changed bytes");
    const started = await apply({ fileIds: [ids.e1, ids.e2] });
    expect(started.statusCode).toBe(202);
    await kernel.scheduler.drain();
    const run = await latestRun(`core.library.${tvId}::rename`);
    expect(run.state).toBe("partial");
    expect(JSON.parse(run.details!).input).toEqual({ planToken: plan.token, fileIds: [ids.e1, ids.e2].sort() });
    expect(await pathOf("e1")).toBe(join(tvRoot, "The Office", "Season 04", "The Office S04E01 1080p.mkv"));
    expect(await pathOf("e2")).toBe(join(tvRoot, "office", "e2.mkv"));

    // A retry keeps the selection: e3 stays where it is.
    await rm(taken);
    await kernel.scheduler.retryRun(run.id);
    await kernel.scheduler.drain();
    const retry = await latestRun(`core.library.${tvId}::rename`);
    expect(JSON.parse(retry.details!).input.fileIds).toEqual([ids.e1, ids.e2].sort());
    expect(JSON.parse(retry.details!).counts).toEqual({ renamed: 1, unchanged: 0, failed: 1 });
    expect(await pathOf("e3")).toBe(join(tvRoot, "office", "e3.mkv"));
    expect(existsSync(join(tvRoot, "office", "e3.mkv"))).toBe(true);
  });

  it("refuses an approved file whose identity changed after the preview, with the same path and version", async () => {
    const plan = (await preview({ fileIds: [ids.e1] })).json();
    expect(plan.items[0]).toMatchObject({ itemKey: `${seriesId}:S04E01` });
    expect(plan.items[0]).not.toHaveProperty("error");
    await kernel.db.updateTable("media_catalog").set({ itemKey: `${seriesId}:S04E04` }).where("fileId", "=", ids.e1!).execute();
    expect((await app.inject({ method: "POST", url: "/api/v1/jobs/file-apply", headers: admin, payload: { token: plan.token, fileIds: [ids.e1] } })).statusCode).toBe(202);
    await kernel.scheduler.drain();
    const run = await latestRun(`core.library.${tvId}::rename`);
    expect(run.state).toBe("partial");
    expect(JSON.parse(run.details!).reasons).toEqual(["office/e1.mkv: Catalog changed since preview."]);
    expect(await pathOf("e1")).toBe(join(tvRoot, "office", "e1.mkv"));
    expect(existsSync(join(tvRoot, "office", "e1.mkv"))).toBe(true);
  });

  it("reads each folder one time and the catalog one time for the subtitle check of a preview", async () => {
    const folder = join(tvRoot, "office");
    const reads = async (fileIds: Array<string | undefined>) => {
      vi.mocked(readdir).mockClear();
      const catalogReads = vi.spyOn(kernel.db, "selectFrom");
      const plan = (await preview({ fileIds })).json();
      expect(plan.items.map((item: { error?: string }) => item.error)).toEqual(fileIds.map(() => undefined));
      const queries = catalogReads.mock.calls.filter(([table]) => String(table) === "media_catalog").length;
      catalogReads.mockRestore();
      return { queries, listings: vi.mocked(readdir).mock.calls.filter(([path]) => resolve(String(path)) === folder).length };
    };
    const one = await reads([ids.e1]), three = await reads([ids.e1, ids.e2, ids.e3]);
    expect([one.listings, three.listings]).toEqual([1, 1]);
    // Each further file adds only the check of its own destination.
    expect(three.queries - one.queries).toBe(2);
  });

  it("does not separate an episode from its subtitle file, also when the subtitle arrives after the preview", async () => {
    await writeFile(join(tvRoot, "office", "e1.en.srt"), "subtitle");
    // A video with its own catalog entry is not a companion.
    await file(tvRoot, tvId, "part", "office/e2 extended.mkv", "existing:part");
    const plan = (await preview({ titles: [{ kind: "series", id: seriesId }] })).json();
    const error = (name: string) => plan.items.find((item: { fileId: string }) => item.fileId === ids[name]).error;
    expect(error("e1")).toMatch(/subtitles/);
    expect([error("e2"), error("e3")]).toEqual([undefined, undefined]);
    const apply = (fileIds: string[]) => app.inject({ method: "POST", url: "/api/v1/jobs/file-apply", headers: admin, payload: { token: plan.token, fileIds } });
    expect((await apply([ids.e1!])).statusCode).toBe(409);

    await writeFile(join(tvRoot, "office", "e3.srt"), "subtitle");
    expect((await apply([ids.e2!, ids.e3!])).statusCode).toBe(202);
    await kernel.scheduler.drain();
    const run = JSON.parse((await latestRun(`core.library.${tvId}::rename`)).details!);
    expect(run.counts).toEqual({ renamed: 1, unchanged: 0, failed: 1 });
    expect(run.reasons).toEqual([expect.stringMatching(/^office\/e3\.mkv: .*subtitles/)]);
    expect(await readdir(join(tvRoot, "office"))).toEqual(["e1.en.srt", "e1.mkv", "e2 extended.mkv", "e3.mkv", "e3.srt"]);
  });
});
