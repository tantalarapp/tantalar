import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { LibraryRepository, MediaCatalogRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { buildServer } from "../apps/server/src/http.js";
import { LibraryService } from "../apps/server/src/library.js";
import { registerLibraryJobs } from "../apps/server/src/runtime-jobs.js";
import { createReviewLibrary, type ReviewLibrary } from "./fixtures/file-review-library.js";

// Review all fixes: one review and one job for every page of the issue list, with a temporary library and the real plugins.

const importer = "dev.tantalar.capability.importer";
const manifest = (id: string, capability: string, entry: string) => ({ id, version: "0.1.0", protocolVersion: 1,
  provides: [capability], requires: [], subscriptions: [], entry: { command: `node ${resolve(entry)}` } });
let kernel: Kernel, app: Awaited<ReturnType<typeof buildServer>>, root: string, media: string;
let admin: Record<string, string>, viewer: Record<string, string>;
let fixture: ReviewLibrary, stopJobs: () => Promise<void>, refreshed: string[][];
const catalog = () => new MediaCatalogRepository(kernel.db);
const small = { name: 3, folder: 1, both: 1, correct: 1 };
const key = () => `core.library.${fixture.libraryId}::rename`;

async function setup(counts?: typeof small) {
  fixture = await createReviewLibrary(kernel, new LibraryRepository(kernel.db), catalog(), media, counts);
  stopJobs = await registerLibraryJobs(kernel.scheduler, library, kernel.container, kernel.bus, kernel.db);
}
let library: LibraryService;
const review = (payload: Record<string, unknown> = {}, headers = admin) => app.inject({ method: "POST", url: "/api/v1/jobs/file-review", headers, payload: { libraryId: fixture.libraryId, ...payload } });
const page = (token: string, query: string, headers = admin) => app.inject({ url: `/api/v1/jobs/file-review/${token}?${query}`, headers });
const issues = async (query = "") => (await app.inject({ url: `/api/v1/jobs/file-issues?libraryId=${fixture.libraryId}${query}`, headers: admin })).json();
const apply = (token: string) => app.inject({ method: "POST", url: "/api/v1/jobs/file-apply", headers: admin, payload: { token } });
async function finish(token: string) {
  const started = await apply(token);
  expect(started.statusCode, started.body).toBe(202);
  await kernel.scheduler.drain();
  return latest();
}
async function latest() {
  const run = (await kernel.scheduler.listRuns(key())).runs[0]!;
  return { ...run, ...JSON.parse(run.details!) as { counts: Record<string, number>; reasons: string[]; input: unknown } };
}
/** Path and content of each file on the disk. */
async function files() {
  const entries = await readdir(media, { recursive: true, withFileTypes: true });
  return new Map(await Promise.all(entries.filter(entry => entry.isFile()).map(async entry => {
    const path = join(entry.parentPath, entry.name);
    return [relative(media, path), await readFile(path, "utf8")] as const;
  })));
}
const pathOf = async (id: string) => relative(media, (await catalog().get(id))!.path);
/** Replaces the answer of one library plugin operation. */
function answer(operation: string, reply: (call: number, real: () => Promise<unknown>) => unknown) {
  const original = kernel.container.resolve.bind(kernel.container);
  let calls = 0;
  vi.spyOn(kernel.container, "resolve").mockImplementation(capability => {
    const provider = original(capability);
    return { pluginId: provider.pluginId, capability: provider.capability, invoke: async (name: string, payload: Record<string, unknown>) =>
      name === operation ? reply(++calls, () => provider.invoke(name, payload)) : provider.invoke(name, payload) } as typeof provider;
  });
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "tantalar-file-review-")));
  media = join(root, "movies");
  kernel = await boot({ env: {}, skipConfigPlugins: true, cliOverrides: { database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  kernel.scheduler.stop();
  await kernel.scheduler.drain();
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.movies", "dev.tantalar.capability.automation.movies", "plugins/movies/dist/plugin.js"), {});
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.library", importer, "plugins/library/dist/plugin.js"), {});
  refreshed = [];
  let batch: string[] = [];
  library = new LibraryService({ bus: kernel.bus, libraries: new LibraryRepository(kernel.db), mediaCatalog: catalog(),
    onCatalogUpsert: async record => { batch.push(record.fileId); }, onScanEnd: async () => { refreshed.push(batch); batch = []; } });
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
  vi.restoreAllMocks();
  await app?.close();
  await stopJobs?.();
  await kernel?.scheduler.drain();
  await kernel?.shutdown();
  if (root) await rm(root, { recursive: true, force: true });
});

describe("a review over many pages", () => {
  it("counts each file one time, then renames all of them in one job and leaves the rest in place", async () => {
    await setup();
    const { ids } = fixture;
    const list = await issues("&pageSize=100");
    // 170 names, 20 folders, 50 with both, 2 copies, 2 with a shared target, 1 occupied and 1 with a subtitle.
    expect(list).toMatchObject({ total: 246, fixable: 242 });
    expect(list.items).toHaveLength(100);

    const before = await files();
    const response = await review();
    expect(response.statusCode, response.body).toBe(200);
    const plan = response.json();
    expect(plan).toMatchObject({ total: 246, ready: 240, names: 220, folders: 70, both: 50, skipped: 6 });
    expect(plan.reasons).toEqual([
      { reason: "Suspected duplicate. Compare the copies first.", count: 2 },
      { reason: "Two files map to the same destination.", count: 2 },
      { reason: "Destination already exists.", count: 1 },
      { reason: expect.stringContaining("Sidecar files"), count: 1 },
    ]);
    // The summary has no list of files. The pages have at most 100.
    expect(response.body.length).toBeLessThan(1000);
    expect(await files()).toEqual(before);

    const seen: string[] = [];
    for (const number of [1, 2, 3]) {
      const { items, total } = (await page(plan.token, `view=ready&page=${number}&pageSize=100`)).json();
      expect(total).toBe(240);
      seen.push(...items.map((item: { fileId: string }) => item.fileId));
    }
    expect(seen).toHaveLength(240);
    expect(new Set(seen)).toEqual(new Set([...ids.name, ...ids.folder, ...ids.both]));
    expect((await page(plan.token, "view=ready&pageSize=101")).statusCode).toBe(400);
    const skipped = (await page(plan.token, "view=skipped&pageSize=100")).json();
    expect(new Set(skipped.items.map((item: { fileId: string }) => item.fileId))).toEqual(new Set([...ids.duplicate, ...ids.shared, ...ids.occupied, ...ids.subtitle]));
    expect((await page(plan.token, "view=skipped&search=sidecar")).json()).toMatchObject({ total: 1, items: [{ fileId: ids.subtitle[0] }] });

    // The Runs list reports the progress while the job works.
    const progress: unknown[] = [];
    answer("rename-file", async (call, real) => {
      if (call === 1 || call === 201) progress.push((await kernel.scheduler.listRuns(key())).runs[0]!.progress);
      return real();
    });
    const run = await finish(plan.token);
    expect(run).toMatchObject({ state: "succeeded", outcome: "240 renamed.", counts: { renamed: 240, unchanged: 0, changed: 0, failed: 0, deferred: 0 }, input: { planToken: plan.token } });
    expect(progress).toEqual([{ done: 0, total: 240 }, { done: 200, total: 240 }]);
    expect(run).not.toHaveProperty("progress");
    expect((await kernel.scheduler.listRuns(key())).total).toBe(1);
    expect(refreshed.map(group => group.length)).toEqual(Array(12).fill(20));

    // No content is lost or replaced, and the files that were left out did not move.
    const after = await files();
    expect([...after.values()].sort()).toEqual([...before.values()].sort());
    for (const group of ["correct", "duplicate", "shared", "occupied", "subtitle"] as const) for (const id of ids[group]) {
      expect(after.get(await pathOf(id)), group).toBe(`video ${await pathOf(id)}`);
    }
    for (const id of seen) expect(await pathOf(id)).toMatch(/^(.+ \(\d{4}\))\/\1 1080p\.mkv$/);
    expect(await issues()).toMatchObject({ total: 6, fixable: 2 });
  }, 60_000);
});

describe("a review of one filter", () => {
  beforeEach(() => setup(small));

  it("covers only the files of the issue filter and the search", async () => {
    const { ids } = fixture;
    const members = async (payload: Record<string, unknown>) => {
      const { token } = (await review(payload)).json();
      return new Set((await page(token, "view=ready")).json().items.map((item: { fileId: string }) => item.fileId));
    };
    expect(await members({ issue: "misplaced" })).toEqual(new Set([...ids.folder, ...ids.both]));
    expect(await members({ issue: "name" })).toEqual(new Set([...ids.name, ...ids.both]));
    expect(await members({ search: " WEBDL " })).toEqual(new Set(ids.both));
    expect(await members({ search: "bluray", issue: "misplaced" })).toEqual(new Set());

    const duplicates = (await review({ issue: "duplicate" })).json();
    expect(duplicates).toMatchObject({ total: 2, ready: 0, skipped: 2 });
    expect((await apply(duplicates.token)).statusCode).toBe(409);

    const { token } = (await review({ issue: "misplaced" })).json();
    expect(await finish(token)).toMatchObject({ state: "succeeded", counts: { renamed: 2 } });
    for (const id of ids.name) expect(await pathOf(id)).toContain("Bluray-1080p");
  });

  it("uses the chosen naming scheme, and leaves out files whose name would lose details", async () => {
    await kernel.container.resolve(importer).invoke("set-scheme", { name: "flat", episodeTemplate: "{series} {episode}", movieTemplate: "{title} {year}" });
    await kernel.container.resolve(importer).invoke("set-scheme", { name: "codec", episodeTemplate: "{series} {episode}", movieTemplate: "Films/{title} {codec}" });
    const flat = (await review({ scheme: "flat" })).json();
    expect((await page(flat.token, "view=ready")).json().items.every((item: { destination: string }) => !item.destination.includes("/"))).toBe(true);
    expect((await review({ scheme: "codec" })).json()).toMatchObject({ ready: 0, reasons: expect.arrayContaining([{ reason: "Metadata is incomplete. Rename this file after a review.", count: 8 }]) });
    expect((await review({ scheme: "missing" })).statusCode).toBe(400);
  });

  it("accepts only administrators and only current reviews", async () => {
    expect((await review({}, viewer)).statusCode).toBe(403);
    expect((await review({}, { cookie: admin.cookie! })).statusCode).toBe(403);
    expect((await review({ issue: "other" })).statusCode).toBe(400);
    const { token } = (await review()).json();
    expect((await page(token, "view=ready", viewer)).statusCode).toBe(403);
    expect((await page("00000000-0000-0000-0000-000000000000", "view=ready")).statusCode).toBe(409);
    // A later review removes the expired one.
    await kernel.db.updateTable("plugin_documents").set({ updatedAt: "2020-01-01T00:00:00.000Z" }).where("docKey", "=", token).execute();
    await review();
    expect((await apply(token)).statusCode).toBe(409);
  });
});

describe("a review of a series library", () => {
  it("renames known episodes, and leaves out versions, missing details and several episodes in one file", async () => {
    await kernel.supervisor.mount(manifest("dev.tantalar.plugin.series", "dev.tantalar.capability.automation.series", "plugins/series/dist/plugin.js"), {});
    await mkdir(media);
    const libraryId = (await new LibraryRepository(kernel.db).create({ name: "Shows", kind: "series", rootPath: media })).id;
    fixture = { libraryId, root: media, ids: {} as ReviewLibrary["ids"] };
    stopJobs = await registerLibraryJobs(kernel.scheduler, library, kernel.container, kernel.bus, kernel.db);
    const { seriesId } = await kernel.container.resolve("dev.tantalar.capability.automation.series").invoke("add-series", { name: "North Point", year: 2020, monitored: false,
      episodes: [1, 2, 3].map(episode => ({ season: 1, episode, title: `Part ${episode}` })) }) as { seriesId: string };
    await kernel.container.resolve(importer).invoke("set-scheme", { name: "titled", episodeTemplate: "{series}/Season {seasonPad2}/{series} S{seasonPad2}E{episodePad2} {title}", movieTemplate: "{title}" });
    for (const [name, key, versionId] of [["one", "S01E01"], ["two", "S01E02"], ["version", "S01E03", "extended"], ["unknown", "S01E09"], ["double", "S01E01-E02"]] as const) {
      await writeFile(join(media, `${name}.mkv`), name);
      await catalog().put({ libraryId, itemKey: `${seriesId}:${key}`, path: join(media, `${name}.mkv`), quality: "1080p", method: "existing", sourceHash: name, ...(versionId ? { versionId } : {}) });
    }
    const plan = (await review({ scheme: "titled" })).json();
    expect(plan).toMatchObject({ ready: 2, skipped: 2 });
    expect(await finish(plan.token)).toMatchObject({ state: "succeeded", counts: { renamed: 2 } });
    expect(await files()).toEqual(new Map([["North Point/Season 01/North Point S01E01 Part 1.mkv", "one"], ["North Point/Season 01/North Point S01E02 Part 2.mkv", "two"],
      ["version.mkv", "version"], ["unknown.mkv", "unknown"], ["double.mkv", "double"]]));
  });
});

describe("an approved review that is out of date", () => {
  beforeEach(() => setup({ ...small, name: 8 }));

  it("leaves each changed file in place and renames the others", async () => {
    const { ids, libraryId } = fixture;
    const { token, ready } = (await review()).json();
    expect(ready).toBe(10);
    const [content, title, copied, taken, subtitle, moved, playing] = ids.name as [string, string, string, string, string, string, string];
    const at = async (id: string) => join(media, await pathOf(id));
    const target = async (id: string) => (await at(id)).replace("Bluray-1080p", "1080p");
    await writeFile(await at(content), "a different and longer video");
    await kernel.db.updateTable("media_catalog").set({ itemKey: (await catalog().get(ids.correct[0]!))!.itemKey, versionId: "default" }).where("fileId", "=", title).execute();
    await writeFile(join(media, "new copy.mkv"), "copy");
    await catalog().put({ libraryId, itemKey: (await catalog().get(copied))!.itemKey, path: join(media, "new copy.mkv"), quality: "1080p", method: "existing", sourceHash: "new" });
    await writeFile(await target(taken), "someone else's video");
    await writeFile((await at(subtitle)).replace(".mkv", ".en.srt"), "subtitle");
    await kernel.db.deleteFrom("media_catalog").where("fileId", "=", moved).execute();
    kernel.container.register({ pluginId: "fixture", capability: "dev.tantalar.capability.serving", invoke: async () => ({ sessions: [{ fileId: playing }] }) });
    const before = await files();

    const run = await finish(token);
    expect(run.state).toBe("partial");
    expect(run.counts).toEqual({ renamed: 3, unchanged: 0, changed: 3, failed: 3, deferred: 1 });
    expect(run.outcome).toBe("3 renamed, 3 changed since the review, 3 failed, 1 left for later.");
    const text = run.reasons.join("\n");
    for (const part of ["File changed since preview", "Now a suspected duplicate", "destination already exists", "Sidecar files", "active playback session", "Review the fixes again"]) expect(text).toContain(part);
    const after = await files();
    expect([...after.values()].sort()).toEqual([...before.values()].sort());
    for (const id of [content, title, copied, taken, subtitle, playing]) expect(after.has(await pathOf(id)) && (await pathOf(id)).includes("Bluray")).toBe(true);
    expect(await readFile(await target(taken), "utf8")).toBe("someone else's video");
  });

  it("moves nothing after a change of the naming scheme", async () => {
    const { token } = (await review()).json();
    await kernel.container.resolve(importer).invoke("set-scheme", { name: "default", episodeTemplate: "{series} {episode}", movieTemplate: "{title} {year}" });
    const before = await files();
    expect(await finish(token)).toMatchObject({ state: "partial", counts: { renamed: 0, changed: 10 } });
    expect(await files()).toEqual(before);
  });

  it("stops when an import starts, and a retry renames only the rest", async () => {
    const { token } = (await review()).json();
    answer("rename-file", (call, real) => call === 5 ? { busy: true } : real());
    const first = await finish(token);
    expect(first).toMatchObject({ state: "partial", outcome: "4 renamed, 6 left for later.", counts: { renamed: 4, deferred: 6, failed: 0 } });
    expect(first.reasons).toEqual([expect.stringContaining("An import started")]);
    vi.restoreAllMocks();
    await kernel.scheduler.retryRun(first.id);
    await kernel.scheduler.drain();
    expect(await latest()).toMatchObject({ state: "succeeded", counts: { renamed: 6, unchanged: 4 } });
  });

  it("corrects the catalog on a retry when the first run moved the file but could not save it", async () => {
    const { token } = (await review()).json();
    // The plugin moves the file, then its answer is lost.
    answer("rename-file", async (call, real) => { await real(); if (call === 1) throw new Error("connection lost"); return {}; });
    const first = await finish(token);
    expect(first.counts).toMatchObject({ renamed: 9, failed: 1 });
    vi.restoreAllMocks();
    await kernel.scheduler.retryRun(first.id);
    await kernel.scheduler.drain();
    expect(await latest()).toMatchObject({ state: "succeeded", counts: { renamed: 1, unchanged: 9 } });
    for (const id of [...fixture.ids.name, ...fixture.ids.folder, ...fixture.ids.both]) expect((await stat(join(media, await pathOf(id)))).isFile()).toBe(true);
    expect(await issues()).toMatchObject({ fixable: 2 });
  });

  it("keeps its counts when the details of the titles are unavailable", async () => {
    const { token } = (await review()).json();
    const original = kernel.container.resolve.bind(kernel.container);
    vi.spyOn(kernel.container, "resolve").mockImplementation(capability => {
      if (capability === "dev.tantalar.capability.automation.movies") throw new Error("offline");
      return original(capability);
    });
    const before = await files();
    expect((await apply(token)).statusCode).toBe(202);
    await kernel.scheduler.drain();
    expect((await kernel.scheduler.listRuns(key())).runs[0]).toMatchObject({ state: "failed", error: expect.stringContaining("movie details") });
    expect(await files()).toEqual(before);
  });
});
