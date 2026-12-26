import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import type { FastifyInstance } from "fastify";
import { LibraryRepository, MediaCatalogRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { LibraryService } from "../apps/server/src/library.js";
import { FileMaintenance } from "../apps/server/src/file-maintenance.js";
import { VersionProfiles } from "../apps/server/src/version-profiles.js";
import { defaultQualityConfiguration } from "../apps/server/src/quality-settings.js";
import { fileIssues, registerFileIssueRoutes } from "../apps/server/src/file-issues.js";

// fastify is a dependency of the server package, not of the workspace root.
const Fastify = createRequire(resolve("apps/server/package.json"))("fastify") as (options?: object) => FastifyInstance;
const movieCap = "dev.tantalar.capability.automation.movies";
const seriesCap = "dev.tantalar.capability.automation.series";
const importerCap = "dev.tantalar.capability.importer";
const manifest = (id: string, capability: string, entry: string) => ({ id, version: "0.1.0", protocolVersion: 1,
  provides: [capability], requires: [], subscriptions: [], entry: { command: `node ${resolve(entry)}` } });

let kernel: Kernel, root: string, libraryRoot: string, libraryId: string, versionId: string, movieId: string, seriesId: string;
let app: FastifyInstance | undefined;
let admin = true;
const ids: Record<string, string> = {};
const catalog = () => new MediaCatalogRepository(kernel.db);

async function file(name: string, rel: string, input: { itemKey: string; quality: string; method?: "hardlink" | "copy" | "existing"; sourceHash?: string; versionId?: string }) {
  const path = join(libraryRoot, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, name);
  ids[name] = (await catalog().put({ libraryId, path, method: "existing", sourceHash: `hash-${name}`, ...input })).record.fileId;
}

/** Count IPC calls by operation. */
function countCalls() {
  const calls: string[] = [];
  const original = kernel.container.resolve.bind(kernel.container);
  vi.spyOn(kernel.container, "resolve").mockImplementation(capability => {
    const provider = original(capability);
    return { pluginId: provider.pluginId, capability: provider.capability,
      invoke: (operation: string, payload: Record<string, unknown>) => { calls.push(operation); return provider.invoke(operation, payload); } };
  });
  return calls;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-file-issues-"));
  kernel = await boot({ env: {}, skipConfigPlugins: true,
    cliOverrides: { database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  kernel.scheduler.stop();
  await kernel.scheduler.drain();
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.movies", movieCap, "plugins/movies/dist/plugin.js"), {});
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.series", seriesCap, "plugins/series/dist/plugin.js"), {});
  await kernel.supervisor.mount(manifest("dev.tantalar.plugin.library", importerCap, "plugins/library/dist/plugin.js"), {});
  libraryRoot = join(root, "media");
  await mkdir(libraryRoot);
  libraryId = (await new LibraryRepository(kernel.db).create({ name: "Media", kind: "mixed", rootPath: libraryRoot })).id;
  versionId = (await new VersionProfiles(kernel.db).save({ name: "4K HDR", qualityProfile: defaultQualityConfiguration().profiles[2]!, destinationLibraryId: libraryId })).id;
  movieId = (await kernel.container.resolve(movieCap).invoke("add-movie", { title: "Fixture Movie", year: 2024, monitored: false }) as { movieId: string }).movieId;
  seriesId = (await kernel.container.resolve(seriesCap).invoke("add-series", { name: "Show", year: 2020, monitored: false,
    episodes: [{ season: 1, episode: 1, title: "Pilot" }, { season: 1, episode: 2, title: "Second" }] }) as { seriesId: string }).seriesId;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  app = undefined;
  await kernel?.shutdown();
  if (root) await rm(root, { recursive: true, force: true });
  admin = true;
});

async function fixtures() {
  await file("good", "Fixture Movie (2024)/Fixture Movie (2024) 1080p.mkv", { itemKey: movieId, quality: "1080p" });
  // Same title and version as "good": a suspected duplicate whose suggested path is held.
  await file("copy", "loose/Fixture copy.mkv", { itemKey: movieId, quality: "1080p" });
  // Another version of the same title is never a duplicate.
  await file("uhd", "Fixture Movie (2024)/Fixture Movie (2024) 2160p.mkv", { itemKey: movieId, quality: "2160p", versionId });
  await file("e1", "Show/Season 01/wrong.mkv", { itemKey: `${seriesId}:S01E01`, quality: "720p" });
  await file("e2", "Show S01E02 720p.mkv", { itemKey: `${seriesId}:S01E02`, quality: "720p", method: "copy", sourceHash: "same-content" });
  // Unidentified files have no content identity and are not flagged.
  await file("unknown", "random.mkv", { itemKey: "existing:abc", quality: "unknown" });
  await file("multi", "Show/Season 01/Show S01E01-E02.mkv", { itemKey: `${seriesId}:S01E01-E02`, quality: "720p" });
}

describe("file issues", () => {
  it("finds duplicates, folder and name deviations with one batch IPC per source", async () => {
    await fixtures();
    const calls = countCalls();
    const items = await fileIssues(kernel.db, kernel.container, libraryId, "default");
    expect(calls.sort()).toEqual(["get-movies", "get-series-batch", "list-schemes"]);
    expect(items).toEqual([
      { fileId: ids.uhd, source: "Fixture Movie (2024)/Fixture Movie (2024) 2160p.mkv", destination: "Fixture Movie (2024)/Fixture Movie (2024) 2160p - 4K HDR.mkv", issues: ["name"] },
      { fileId: ids.e2, source: "Show S01E02 720p.mkv", destination: "Show/Season 01/Show S01E02 720p.mkv", issues: ["misplaced"] },
      { fileId: ids.e1, source: "Show/Season 01/wrong.mkv", destination: "Show/Season 01/Show S01E01 720p.mkv", issues: ["name"] },
      { fileId: ids.copy, source: "loose/Fixture copy.mkv", destination: "Fixture Movie (2024)/Fixture Movie (2024) 1080p.mkv",
        issues: ["duplicate", "misplaced", "name"], duplicateGroup: expect.stringMatching(/^[a-f0-9]{16}$/), error: "Destination belongs to another catalog file." },
      { fileId: ids.good, source: "Fixture Movie (2024)/Fixture Movie (2024) 1080p.mkv", destination: "Fixture Movie (2024)/Fixture Movie (2024) 1080p.mkv", issues: ["duplicate"], duplicateGroup: expect.any(String) },
    ].sort((a, b) => (a.source < b.source ? -1 : 1)));
    const byId = new Map(items.map(item => [item.fileId, item]));
    expect(byId.get(ids.copy)!.duplicateGroup).toBe(byId.get(ids.good)!.duplicateGroup);
  });

  it("suggests the same paths as the reviewed rename preview", async () => {
    await fixtures();
    await kernel.container.resolve(importerCap).invoke("set-scheme", { name: "titled",
      episodeTemplate: "{series} ({year})/S{seasonPad2}/{episodePad2} - {title} [{quality}]", movieTemplate: "Films/{title} {year}" });
    const library = new LibraryService({ bus: kernel.bus, libraries: new LibraryRepository(kernel.db), mediaCatalog: catalog() });
    const maintenance = new FileMaintenance(kernel.db, library, kernel.container, kernel.scheduler, kernel.bus);
    for (const scheme of ["default", "titled"]) {
      const preview = await maintenance.preview(libraryId, "rename", scheme);
      const issues = new Map((await fileIssues(kernel.db, kernel.container, libraryId, scheme)).map(item => [item.fileId, item]));
      let compared = 0;
      for (const planned of preview.items) {
        const found = issues.get(planned.fileId);
        if (planned.error && planned.destination === planned.source) continue;
        if (planned.source === planned.destination) { expect(found?.issues ?? [], scheme).not.toContain("name"); continue; }
        expect(found?.destination, `${scheme} ${planned.source}`).toBe(planned.destination);
        compared++;
      }
      expect(compared).toBeGreaterThanOrEqual(3);
    }
    const titled = await fileIssues(kernel.db, kernel.container, libraryId, "titled");
    expect(titled.find(item => item.fileId === ids.e1)?.destination).toBe("Show (2020)/S01/01 - Pilot [720p].mkv");
  });

  it("does not flag a name with details that only the release name states", async () => {
    await kernel.container.resolve(importerCap).invoke("set-scheme", { name: "codec",
      episodeTemplate: "{series}/{series} S{seasonPad2}E{episodePad2} {codec}", movieTemplate: "{title} {codec}/{title}" });
    await file("named", "Show/Show S01E01 H264.mkv", { itemKey: `${seriesId}:S01E01`, quality: "720p" });
    await file("moved", "loose/Show S01E02 H264.mkv", { itemKey: `${seriesId}:S01E02`, quality: "720p" });
    await file("film", "Fixture Movie HEVC/Fixture Movie.mkv", { itemKey: movieId, quality: "1080p" });
    expect((await fileIssues(kernel.db, kernel.container, libraryId, "codec")).map(item => [item.fileId, item.issues])).toEqual([[ids.moved, ["misplaced"]]]);
  });

  it("flags imported content twice in one version, never across versions", async () => {
    await file("a", "a.mkv", { itemKey: movieId, quality: "1080p", method: "hardlink", sourceHash: "content" });
    await file("b", "b.mkv", { itemKey: `${seriesId}:S01E01`, quality: "1080p", method: "copy", sourceHash: "content" });
    await file("c", "c.mkv", { itemKey: `${seriesId}:S01E02`, quality: "1080p", method: "copy", sourceHash: "content", versionId });
    const items = await fileIssues(kernel.db, kernel.container, libraryId, "default");
    expect(items.find(item => item.fileId === ids.a)?.issues).toContain("duplicate");
    expect(items.find(item => item.fileId === ids.b)?.issues).toContain("duplicate");
    expect(items.find(item => item.fileId === ids.c)?.issues).not.toContain("duplicate");
    // A file in an item group and a content group links both groups.
    await file("d", "d.mkv", { itemKey: `${seriesId}:S01E01`, quality: "1080p", method: "existing" });
    const linked = await fileIssues(kernel.db, kernel.container, libraryId, "default");
    const groups = new Set(linked.filter(item => [ids.a, ids.b, ids.d].includes(item.fileId)).map(item => item.duplicateGroup));
    expect([...groups]).toEqual([expect.stringMatching(/^[a-f0-9]{16}$/)]);
  });

  it("flags unmatched siblings with the same name identity, never other editions or episodes", async () => {
    await file("proper", "Movies/The Odyssey (2026)/The Odyssey (2026) Bluray-2160p Proper.mkv", { itemKey: "existing:proper", quality: "unknown" });
    await file("plain", "Movies/The Odyssey (2026)/The Odyssey (2026) 2160p.mkv", { itemKey: "existing:plain", quality: "unknown" });
    await file("cut", "Movies/The Odyssey (2026)/The Odyssey (2026) Extended 2160p.mkv", { itemKey: "existing:cut", quality: "unknown" });
    await file("rv", "Rv/RV (2006) Bluray-1080p.mp4", { itemKey: movieId, quality: "1080p" });
    await file("rvCopy", "Rv/Rv.mp4", { itemKey: "existing:rv", quality: "unknown" });
    await file("x1", "TV/Other/Season 01/Other S01E01 720p.mkv", { itemKey: "existing:x1", quality: "unknown" });
    await file("x1b", "TV/Other/Season 01/Other.S01E01.PROPER.1080p.mkv", { itemKey: "existing:x1b", quality: "unknown" });
    await file("x2", "TV/Other/Season 01/Other S01E02 720p.mkv", { itemKey: "existing:x2", quality: "unknown" });
    const items = new Map((await fileIssues(kernel.db, kernel.container, libraryId, "default")).map(item => [item.fileId, item]));
    expect(items.get(ids.proper)?.duplicateGroup).toMatch(/^[a-f0-9]{16}$/);
    expect(items.get(ids.plain)?.duplicateGroup).toBe(items.get(ids.proper)?.duplicateGroup);
    expect(items.get(ids.cut)?.issues ?? []).not.toContain("duplicate");
    expect(items.get(ids.x1)?.duplicateGroup).toMatch(/^[a-f0-9]{16}$/);
    expect(items.get(ids.x1b)?.duplicateGroup).toBe(items.get(ids.x1)?.duplicateGroup);
    expect(items.get(ids.x2)?.issues ?? []).not.toContain("duplicate");
    expect(items.get(ids.rvCopy)?.duplicateGroup).toMatch(/^[a-f0-9]{16}$/);
    expect(items.get(ids.rv)?.duplicateGroup).toBe(items.get(ids.rvCopy)?.duplicateGroup);
  });

  it("serves an admin-only paged, filtered and sorted list with counts before filters", async () => {
    await fixtures();
    app = Fastify();
    registerFileIssueRoutes(app, { db: kernel.db, container: kernel.container,
      requireAdmin: async (_request, reply) => { if (admin) return { userId: "admin" }; await reply.code(403).send({ error: "admin only" }); return null; } });
    const get = (query: string) => app!.inject({ method: "GET", url: `/api/v1/jobs/file-issues?libraryId=${libraryId}${query}` });
    const all = await get("");
    expect(all.statusCode, all.body).toBe(200);
    expect(all.json()).toMatchObject({ total: 5, counts: { duplicate: 2, misplaced: 2, name: 3 } });
    const filtered = (await get("&issue=duplicate&sort=destination&dir=desc&pageSize=1&page=2")).json();
    expect(filtered).toMatchObject({ total: 2, counts: { duplicate: 2, misplaced: 2, name: 3 } });
    expect(filtered.items.map((item: { fileId: string }) => item.fileId)).toEqual([[ids.good, ids.copy].sort()[1]]); // Equal destinations keep ascending file IDs.
    expect((await get("&search=SEASON")).json()).toMatchObject({ total: 2 });
    const group = all.json().items.find((item: { fileId: string }) => item.fileId === ids.good).duplicateGroup;
    const peers = (await get(`&duplicateGroup=${group}`)).json();
    expect(peers.items.map((item: { fileId: string }) => item.fileId).sort()).toEqual([ids.good, ids.copy].sort());
    expect(peers).toMatchObject({ total: 2, counts: { duplicate: 2, misplaced: 2, name: 3 } });
    expect((await get("&duplicateGroup=bad")).statusCode).toBe(400);
    expect((await get("&sort=destination&dir=asc")).json().items.map((item: { destination: string }) => item.destination)).toEqual([
      "Fixture Movie (2024)/Fixture Movie (2024) 1080p.mkv", "Fixture Movie (2024)/Fixture Movie (2024) 1080p.mkv",
      "Fixture Movie (2024)/Fixture Movie (2024) 2160p - 4K HDR.mkv", "Show/Season 01/Show S01E01 720p.mkv", "Show/Season 01/Show S01E02 720p.mkv"]);
    expect((await get("&scheme=missing")).statusCode).toBe(400);
    expect((await get("&issue=other")).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/v1/jobs/file-issues?libraryId=nope" })).statusCode).toBe(404);
    admin = false;
    expect((await get("")).statusCode).toBe(403);
  });

  it("reports unavailable metadata instead of claiming there are no issues", async () => {
    await file("movie", "loose.mkv", { itemKey: movieId, quality: "1080p" });
    const resolve = kernel.container.resolve.bind(kernel.container);
    vi.spyOn(kernel.container, "resolve").mockImplementation(capability => {
      if (capability === movieCap) throw new Error("offline");
      return resolve(capability);
    });
    app = Fastify();
    registerFileIssueRoutes(app, { db: kernel.db, container: kernel.container, requireAdmin: async () => true });
    const result = await app.inject({ method: "GET", url: `/api/v1/jobs/file-issues?libraryId=${libraryId}` });
    expect(result.statusCode).toBe(503);
    expect(result.json().error).toContain("movie");
  });

  it("keeps the IPC count fixed across several shows", async () => {
    const shows = 3, perShow = 4;
    for (let show = 0; show < shows; show++) {
      await kernel.container.resolve(seriesCap).invoke("add-series", { name: `Bench ${show}`, monitored: false,
        episodes: Array.from({ length: perShow }, (_, index) => ({ season: 1 + Math.floor(index / 20), episode: 1 + index % 20, title: `Episode ${index}` })) });
    }
    const rows = [];
    for (let show = 0; show < shows; show++) for (let index = 0; index < perShow; index++) {
      const season = String(1 + Math.floor(index / 20)).padStart(2, "0"), episode = String(1 + index % 20).padStart(2, "0");
      rows.push({ libraryId, itemKey: `series-bench-${show}:S${season}E${episode}`, quality: "1080p", method: "existing" as const,
        sourceHash: `bench-${show}-${index}`, path: join(libraryRoot, `Bench ${show}`, index % 2 ? `Season ${season}` : "", `Bench ${show} S${season}E${episode} 1080p.mkv`) });
    }
    for (let offset = 0; offset < rows.length; offset += 500) await catalog().putBatch(rows.slice(offset, offset + 500));
    const calls = countCalls();
    const items = await fileIssues(kernel.db, kernel.container, libraryId, "default");
    expect(calls.sort()).toEqual(["get-series-batch", "list-schemes"]);
    expect(items).toHaveLength(rows.length / 2);
    expect(items.every(item => item.issues.join() === "misplaced")).toBe(true);
  });
});
